// Pool Authority - Stripe Payment Server + Pool360 Auto-Import + Email + AI Tech Assist
// This server handles secure Stripe payment processing, Pool360 invoice imports, email sending, and AI diagnostics

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');
const multer = require('multer');
const sharp = require('sharp');
const Anthropic = require('@anthropic-ai/sdk').default || require('@anthropic-ai/sdk');
const OpenAI = require('openai').default || require('openai');
const mammoth = require('mammoth');
const XLSX = require('xlsx');
const JSZip = require('jszip');
const { settleCheckoutSession, markReceiptSent } = require('./lib/settlePayment');

const app = express();
// Payment destinations can change after an edit or payment. Never cache a redirect
// or a transient error in browsers, email scanners, or intermediate proxies.
app.use((req, res, next) => {
  if (req.method === 'GET' && (/^\/pay\//.test(req.path) || /^\/[A-Za-z0-9]{8}$/.test(req.path))) {
    res.set('Cache-Control', 'no-store, max-age=0');
    res.set('Pragma', 'no-cache');
    const started = Date.now();
    res.on('finish', () => {
      if (res.statusCode >= 400) console.warn('Payment page request failed', {
        path: req.path, status: res.statusCode, durationMs: Date.now() - started,
      });
    });
  }
  next();
});
// Behind Render's proxy: trust it so req.ip is the real client (per-IP rate limits
// actually work) and req.protocol is https (generated links aren't http://).
app.set('trust proxy', 1);

// Your Stripe Secret Key (use environment variable in production!)
const stripe = process.env.STRIPE_SECRET_KEY ? Stripe(process.env.STRIPE_SECRET_KEY) : null;
if (!stripe) {
  console.warn('WARNING: STRIPE_SECRET_KEY not set. Payment features will be disabled.');
}

// A Payment Link can create a new Checkout Session every time it is opened. Looking
// only at the newest 20 sessions can therefore hide an older successful payment behind
// later unpaid opens. Page through the link's sessions so reconciliation is exhaustive.
async function listPaymentLinkCheckoutSessions(paymentLinkId, { stopAfterPaid = false, maxSessions = 500 } = {}) {
  const sessions = [];
  let startingAfter;
  while (sessions.length < maxSessions) {
    const params = {
      payment_link: paymentLinkId,
      limit: Math.min(100, maxSessions - sessions.length),
    };
    if (startingAfter) params.starting_after = startingAfter;
    const page = await stripe.checkout.sessions.list(params);
    sessions.push(...page.data);
    if ((stopAfterPaid && page.data.some(s => s.payment_status === 'paid')) || !page.has_more || page.data.length === 0) break;
    startingAfter = page.data[page.data.length - 1].id;
  }
  return sessions;
}

// Supabase client with service role key (for auto-import writes)
const supabaseUrl = process.env.SUPABASE_URL;
if (!supabaseUrl) {
  console.warn('WARNING: SUPABASE_URL not set. Supabase features will be disabled.');
}
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const supabase = (supabaseUrl && supabaseServiceKey) ? createClient(supabaseUrl, supabaseServiceKey) : null;

// ============================================================
// CORS — restrict to your actual domain(s) in production
// ============================================================
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim())
  : ['http://localhost:3000', 'http://localhost:5173', 'http://localhost:8100', 'https://pool-authority.vercel.app'];

const apiCors = cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, curl, server-to-server)
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin) || ALLOWED_ORIGINS.includes('*')) {
      return callback(null, true);
    }
    callback(new Error('Not allowed by CORS'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
  credentials: true,
});
// Customer payment pages are public top-level navigation, not authenticated API
// calls. Sandboxed viewers can send Origin: null. Do not reject their navigation,
// and do not grant cross-origin script access or credentials to these pages.
const isPublicPaymentNavigation = (req) => ['GET', 'HEAD'].includes(req.method) && (
  /^\/[A-Za-z0-9]{8}\/?$/.test(req.path) ||
  /^\/pay\/[A-Za-z0-9]{8}\/?$/.test(req.path) ||
  /^\/pay\/invoice\/plink_[A-Za-z0-9]+\/?$/.test(req.path) ||
  /^\/payment-(success|cancelled)\/?$/.test(req.path)
);
app.use((req, res, next) => isPublicPaymentNavigation(req) ? next() : apiCors(req, res, next));

// ============================================================
// Webhook route MUST be before express.json() to get raw body
// ============================================================
app.post('/api/webhook', express.raw({ type: 'application/json' }), handleStripeWebhook);
// Resend delivery events (bounces, spam complaints, delays). Raw body for signature checks.
app.post('/api/webhooks/resend', express.raw({ type: 'application/json' }), handleResendWebhook);

app.use(express.json({ limit: '10mb' }));

// ============================================================
// HTML escaping utility — prevents XSS in emails and templates
// ============================================================
const escapeHtml = (str) => {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};

// ============================================================
// Authentication Middleware
// ============================================================
const authenticateUser = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header' });
  }
  const token = authHeader.replace('Bearer ', '');
  try {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Authentication failed' });
  }
};

// Optional auth — sets req.user if token present but doesn't block
const optionalAuth = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ') && supabase) {
    try {
      const token = authHeader.replace('Bearer ', '');
      const { data: { user } } = await supabase.auth.getUser(token);
      if (user) req.user = user;
    } catch (e) { /* continue without auth */ }
  }
  next();
};

// Simple rate limiter (in-memory, per-IP)
const rateLimitStore = new Map();
const rateLimit = (maxRequests, windowMs) => (req, res, next) => {
  const key = req.ip + ':' + req.path;
  const now = Date.now();
  const entry = rateLimitStore.get(key);
  if (!entry || now - entry.windowStart > windowMs) {
    rateLimitStore.set(key, { windowStart: now, count: 1 });
    return next();
  }
  if (entry.count >= maxRequests) {
    return res.status(429).json({ error: 'Too many requests. Please try again later.' });
  }
  entry.count++;
  return next();
};
// Clean up rate limit store every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitStore) {
    if (now - entry.windowStart > 300000) rateLimitStore.delete(key);
  }
}, 300000);

// Store for payment sessions (in production, use a real database)
const paymentSessions = new Map();
// Short code -> payment URL mapping for short links
const shortLinks = new Map();
// Host customers see in payment links. Set PUBLIC_PAY_BASE_URL (e.g.
// https://pay.poolauthoritycny.com) once that domain points at this service; until
// then links use whatever host the API was called on.
const publicPayBase = (req) => {
  const configured = (process.env.PUBLIC_PAY_BASE_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^\s/]+$/.test(configured)) return configured;
  return `${req.protocol}://${req.get('host')}`;
};
if (process.env.PUBLIC_PAY_BASE_URL && !/^https?:\/\/[^\s/]+\/*$/.test(process.env.PUBLIC_PAY_BASE_URL.trim())) {
  console.warn(`PUBLIC_PAY_BASE_URL "${process.env.PUBLIC_PAY_BASE_URL}" is not a bare https://host — ignored; payment links will use the request host.`);
}
const generateShortCode = () => {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let code = '';
  for (let i = 0; i < 8; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
};
// Clean up old in-memory caches every hour (prevent memory leak)
// Short links resolve from Supabase if evicted, so this is safe
setInterval(() => {
  const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const [id, session] of paymentSessions) {
    if (new Date(session.createdAt).getTime() < oneWeekAgo) {
      paymentSessions.delete(id);
    }
  }
  // Only evict from memory cache after 30 days — links stay valid via Supabase fallback
  const thirtyDaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000;
  for (const [code, link] of shortLinks) {
    if (new Date(link.createdAt).getTime() < thirtyDaysAgo) {
      shortLinks.delete(code);
    }
  }
}, 60 * 60 * 1000);

// ============================================================
// Email Setup (Resend HTTP API)
// ============================================================

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const EMAIL_FROM = process.env.EMAIL_FROM || 'Pool Authority <noreply@poolauthoritymail.com>';
const EMAIL_REPLY_TO = process.env.EMAIL_REPLY_TO || 'info@poolauthoritymail.com';

// Process email template: replace {{variable}} placeholders and handle {{#if var}}...{{/if}} blocks
const processTemplate = (template, data) => {
  if (!template) return '';
  let result = template;
  // Handle {{#if var}}...{{/if}} blocks
  result = result.replace(/\{\{#if\s+(\w+)\}\}([\s\S]*?)\{\{\/if\}\}/g, (match, varName, content) => {
    return data[varName] ? content : '';
  });
  // Replace {{variable}} placeholders — use replaceAll to avoid ReDoS from regex-special keys
  for (const [key, value] of Object.entries(data)) {
    result = result.replaceAll(`{{${key}}}`, escapeHtml(value) || '');
  }
  // Strip any remaining unreplaced {{...}} placeholders
  result = result.replace(/\{\{[^}]+\}\}/g, '');
  return result;
};

// Convert markdown-style text to HTML for email
const textToHtml = (text) => {
  if (!text) return '';
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" style="color:#1e3a5f;text-decoration:underline;">$1</a>')
    .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
    .replace(/\n/g, '<br>')
    .replace(/• /g, '&bull; ');
};

// Build a styled payment button for emails
const buildPaymentButton = (url) => {
  // Softer copy + simpler styling — avoids phishing-trigger words ("Pay Now",
  // "Securely"), emojis in CTAs, and the heavy gradient that some filters flag.
  return `<div style="text-align:center;margin:28px 0;">
<a href="${escapeHtml(url)}" target="_blank" style="display:inline-block;background:#2563eb;color:#ffffff;font-size:16px;font-weight:600;padding:14px 36px;border-radius:6px;text-decoration:none;">View invoice and pay</a>
</div>`;
};

// Saved templates are user-editable. Some older templates contain a bare
// {{payment_link}} instead of Markdown such as [Pay]({{payment_link}}). Make both
// forms produce the same obvious, clickable button. If a customized template has
// lost the placeholder altogether, append the button so an invoice never goes out
// without a usable way to pay.
const ensurePaymentButton = (htmlBody, paymentLink) => {
  if (!paymentLink) return htmlBody;
  const escapedLink = escapeHtml(paymentLink);
  const escapedForRegex = escapedLink.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const button = buildPaymentButton(paymentLink);
  let replacedAnchor = false;
  let result = htmlBody.replace(
    new RegExp(`<a\\s+[^>]*href=["']${escapedForRegex}["'][^>]*>.*?<\\/a>`, 'gi'),
    () => {
      replacedAnchor = true;
      return button;
    }
  );
  if (replacedAnchor) return result;
  if (result.includes(escapedLink)) return result.replaceAll(escapedLink, button);
  return `${result}<br><br>${button}`;
};

// Build photo HTML for embedding in emails
const buildPhotosHtml = (photoUrls) => {
  if (!photoUrls || !Array.isArray(photoUrls) || photoUrls.length === 0) return '';
  const images = photoUrls
    .filter(url => typeof url === 'string' && /^https?:\/\//.test(url))
    .map(url =>
      `<img src="${escapeHtml(url)}" alt="Service photo" style="width:100%;max-width:560px;height:auto;border-radius:8px;display:block;" />`
    ).join('<div style="height:12px;"></div>');
  if (!images) return '';
  return `<div style="margin-top:20px;padding-top:16px;border-top:1px solid #eee;">
    <h3 style="margin:0 0 12px 0;color:#1e3a5f;font-size:16px;">Service Photos</h3>
    ${images}
  </div>`;
};

// Build a styled HTML email wrapper
const buildEmailHtml = (bodyContent, companySettings) => {
  const companyName = escapeHtml(companySettings?.companyName || 'Pool Authority');
  const companyPhone = escapeHtml(companySettings?.phone || '');
  // Footer shows the company's contact address, else the bare From address — never the
  // "Name <address>" form (it printed literally in every customer email).
  const fromBare = (EMAIL_FROM.match(/<([^>]+)>/) || [null, EMAIL_FROM])[1];
  const companyEmail = escapeHtml(companySettings?.email || fromBare);
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f4f4;font-family:Arial,sans-serif;">
<div style="max-width:600px;margin:20px auto;background:#ffffff;border-radius:8px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.1);">
  <div style="background:#1e3a5f;padding:20px 24px;text-align:center;">
    <h1 style="color:#ffffff;margin:0;font-size:22px;">${companyName}</h1>
  </div>
  <div style="padding:24px;color:#333;line-height:1.6;font-size:15px;">
    ${bodyContent}
  </div>
  <div style="background:#f8f9fa;padding:16px 24px;text-align:center;color:#888;font-size:12px;border-top:1px solid #eee;">
    ${companyName}${companyPhone ? ' | ' + companyPhone : ''}${companyEmail ? ' | ' + companyEmail : ''}
  </div>
</div>
</body></html>`;
};

// Send email via Resend HTTP API
// Generate a plain-text version of an HTML email body.
// Gmail/Outlook strongly prefer multipart (text + html) over HTML-only;
// HTML-only is one of the biggest deliverability red flags.
const htmlToText = (html) => {
  if (!html) return '';
  return String(html)
    // Drop entire <head>, <style>, <script> blocks
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    // Block-level tags → line breaks
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    // Links → "text (url)"
    .replace(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
    // Images with alt text → [alt]
    .replace(/<img[^>]*alt="([^"]*)"[^>]*\/?>/gi, '[$1]')
    .replace(/<img[^>]*\/?>/gi, '')
    // Strip everything else
    .replace(/<[^>]+>/g, '')
    // Decode common HTML entities
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&hellip;/g, '…')
    .replace(/&#x?[0-9a-f]+;/gi, '')
    // Cleanup whitespace
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
};

const sendEmail = async (to, subject, htmlBody, fromName, attachments) => {
  if (!RESEND_API_KEY) {
    throw new Error('Email not configured. Set RESEND_API_KEY environment variable on Render.');
  }
  const emailMatch = EMAIL_FROM.match(/<([^>]+)>/);
  const fromAddress = emailMatch ? emailMatch[1] : EMAIL_FROM;
  const from = fromName ? `${fromName} <${fromAddress}>` : EMAIL_FROM;
  const payload = {
    from,
    to: [to],
    subject,
    html: htmlBody,
    text: htmlToText(htmlBody),  // plain-text alternative → big deliverability win
    reply_to: EMAIL_REPLY_TO,
  };
  if (attachments && attachments.length > 0) {
    payload.attachments = attachments;
  }
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok) {
    throw new Error(result.message || JSON.stringify(result));
  }
  return result;
};

// ============================================================
// Pool360 Auto-Import Helpers
// ============================================================

const categorizePool360Item = (description) => {
  const desc = (' ' + description.toLowerCase() + ' ');
  // Wear items first — replacement parts (check before equipment since 'filter' overlaps)
  const wearKeywords = [
    'plug','gasket','o-ring','oring','basket','valve','lid','cover','guard',
    'adapter','fitting','impeller','diverter','skimmer','drain plug',
    'flap','weir','eyeball','return fitting',
    'cartridge','lateral','standpipe','clamp','union','coupling','elbow',
    'cleaner bag','sweep','tire','wheel','diaphragm','spring',
    'bearing','pressure gauge','air relief','motor','capacitor','diffuser',
    'strainer','spider gasket','faceplate','multiport','shaft seal',
    'pump lid','pump basket','filter lid','check valve',
    'salt cell','light gasket','lens gasket','grid set','grid element',
    'drain cap','end cap','hose section',
    'seal','nozzle','brush','hose','tube','belt','tripper','vac head',
    'test strip','reagent','test kit','comparator','dpd','phenol red',
    'thermometer','skimmer sock','leaf rake','pole','telepole',
  ];
  if (wearKeywords.some(k => desc.includes(k))) return 'wear_item';
  // Equipment — capital items
  const equipmentKeywords = [
    'pump','filter','heater','heat pump','cleaner','automation','controller',
    'blower','light','led','generator','feeder','robot','slide','ladder','rail',
    'diving','board',
  ];
  if (equipmentKeywords.some(k => desc.includes(k))) return 'equipment';
  // Default to chemical — pool supply orders are mostly chemicals/consumables
  return 'chemical';
};

const categorizeWearSubtype = (description) => {
  const value = String(description || '').toLowerCase();
  if (/pump|filter|heater|cleaner|robot|automation|controller|motor|salt cell|light\b|blower|generator/.test(value)) return 'equipment';
  if (/o-?ring|gasket|seal|plug|basket|fitting|valve|impeller|cartridge|lateral|clamp|union|coupling|elbow|gauge|capacitor|diffuser|bearing/.test(value)) return 'part';
  if (/brush|net|leaf rake|pole|hose|vac head|test kit|reagent|test strip|thermometer|skimmer sock/.test(value)) return 'supply';
  return 'wear_item';
};

const categorizeChemicalCategory = (description) => {
  const value = String(description || '').toLowerCase();
  if (/chlor|shock|cal[- ]?hypo|dichlor|trichlor|brom/.test(value)) return 'sanitizer';
  if (/acid|alkalinity|bicarb|soda ash|ph (?:up|down)|calcium|hardness|stabilizer|cyanur/.test(value)) return 'water_balance';
  if (/algaecide|phosphate|clarifier|enzyme|metal|stain|scale/.test(value)) return 'specialty';
  if (/salt/.test(value)) return 'salt';
  if (/antifreeze|winter/.test(value)) return 'winterizing';
  return 'other';
};

const detectPool360Unit = (description, unitOfMeasure) => {
  const desc = description.toUpperCase();
  const multiLbMatch = desc.match(/(\d+)\s*X\s*(\d+\.?\d*)\s*(?:LB|#)/);
  if (multiLbMatch) return { unit: 'lbs', conversionFactor: parseInt(multiLbMatch[1]) * parseFloat(multiLbMatch[2]) };
  const weightMatch = desc.match(/(\d+)\s*(?:LB|#)/);
  if (weightMatch) return { unit: 'lbs', conversionFactor: parseInt(weightMatch[1]) };
  const multiGalMatch = desc.match(/(\d+)\s*X\s*(\d+\.?\d*)\s*GAL/);
  if (multiGalMatch) return { unit: 'gal', conversionFactor: parseInt(multiGalMatch[1]) * parseFloat(multiGalMatch[2]) };
  // Slash-separated gallons: "6/1GAL", "4/1GAL", "2/2.5GAL"
  const slashGal = desc.match(/(\d+)\s*\/\s*(\d+(?:\.\d+)?)\s*GAL/i);
  if (slashGal) return { unit: 'gal', conversionFactor: parseInt(slashGal[1]) * parseFloat(slashGal[2]) };
  const galMatch = desc.match(/(\d+\.?\d*)\s*GAL/);
  if (galMatch) return { unit: 'gal', conversionFactor: parseFloat(galMatch[1]) };
  const multiQtMatch = desc.match(/(\d+)\s*X\s*(\d+)\s*QT/);
  if (multiQtMatch) return { unit: 'oz', conversionFactor: parseInt(multiQtMatch[1]) * parseInt(multiQtMatch[2]) * 32 };
  const qtMatch = desc.match(/(\d+)\s*QT/);
  if (qtMatch) return { unit: 'oz', conversionFactor: parseInt(qtMatch[1]) * 32 };
  const ozMatch = desc.match(/(\d+\.?\d*)\s*OZ/);
  if (ozMatch) return { unit: 'oz', conversionFactor: parseFloat(ozMatch[1]) };
  if (unitOfMeasure === 'GL') return { unit: 'gal', conversionFactor: 1 };
  if (unitOfMeasure === 'BG' || unitOfMeasure === 'BK' || unitOfMeasure === 'PL') return { unit: 'lbs', conversionFactor: 1 };
  if (unitOfMeasure === 'DZ') return { unit: 'each', conversionFactor: 12 };
  // For cases/boxes/packs, try to detect pack count from description
  if (unitOfMeasure === 'CS' || unitOfMeasure === 'BX' || unitOfMeasure === 'PK') {
    // Detect gallon cases first (e.g., antifreeze "6/1GAL", or "4 GAL" cases)
    const csSlashGal = desc.match(/(\d+)\s*\/\s*(\d+(?:\.\d+)?)\s*GAL/i);
    if (csSlashGal) return { unit: 'gal', conversionFactor: parseInt(csSlashGal[1]) * parseFloat(csSlashGal[2]) };
    if (/GAL/i.test(desc)) {
      const csGalMatch = desc.match(/(\d+(?:\.\d+)?)\s*GAL/i);
      const csPackMatch = desc.match(/(\d+)\s*(?:PK|PACK|COUNT|CT|PCS?|\/\s*CS|\/\s*CASE)\b/);
      const galPerUnit = csGalMatch ? parseFloat(csGalMatch[1]) : 1;
      const packCount = csPackMatch ? parseInt(csPackMatch[1]) : 1;
      return { unit: 'gal', conversionFactor: packCount * galPerUnit };
    }
    const packMatch = desc.match(/(\d+)\s*(?:PK|PACK|COUNT|CT|PCS?)\b/);
    if (packMatch) return { unit: 'each', conversionFactor: parseInt(packMatch[1]) };
    const perMatch = desc.match(/(\d+)\s*(?:\/|PER)\s*(?:CS|CASE|BX|BOX)\b/);
    if (perMatch) return { unit: 'each', conversionFactor: parseInt(perMatch[1]) };
    const cntMatch = desc.match(/(\d+)\s*X\s*(\d+)(?:\s|$)/);
    if (cntMatch) return { unit: 'each', conversionFactor: parseInt(cntMatch[1]) * parseInt(cntMatch[2]) };
    return { unit: 'each', conversionFactor: 1 };
  }
  return { unit: 'each', conversionFactor: 1 };
};

// Use product code middle number as category signal
// Pool360 codes: PREFIX-MIDDLE-ITEM (e.g., PPG-50-1375)
// Middle 50 = chemicals, 06/25 = parts, 10/20/45 = equipment
const categorizeByProductCode = (productCode) => {
  const middleMatch = productCode.match(/[A-Z]+-(\d+)-/);
  if (!middleMatch) return null;
  const mid = parseInt(middleMatch[1]);
  if (mid === 50) return 'chemical';
  if ([6, 25].includes(mid)) return 'wear_item';
  if ([10, 20, 35, 45].includes(mid)) return 'equipment';
  return null;
};

const buildPool360Item = (productCode, catalogInfo, description, uomMatch, savedMapping) => {
  const fullText = (catalogInfo + ' ' + description).trim();
  const codeType = categorizeByProductCode(productCode);
  const autoType = savedMapping?.itemType || codeType || categorizePool360Item(fullText);
  const autoUnit = detectPool360Unit(fullText, uomMatch[1]);
  return {
    lineNum: parseInt(uomMatch.lineNum || 0),
    productCode,
    description: description || catalogInfo || `Product ${productCode}`,
    catalogInfo: catalogInfo || '',
    unitOfMeasure: uomMatch[1],
    openQty: parseInt(uomMatch[2]),
    orderedQty: parseInt(uomMatch[3]),
    shippedQty: parseInt(uomMatch[4]),
    backOrder: parseInt(uomMatch[5]),
    unitPrice: parseFloat(uomMatch[6]),
    totalPrice: parseFloat(uomMatch[7]),
    itemName: savedMapping?.itemName || description || catalogInfo || `Product ${productCode}`,
    itemType: autoType,
    inventoryType: autoType === 'equipment' ? 'equipment' : categorizeWearSubtype(fullText),
    usageUnit: savedMapping?.usageUnit || autoUnit.unit,
    conversionFactor: savedMapping?.conversionFactor || autoUnit.conversionFactor,
    category: savedMapping?.category || (autoType === 'chemical' ? categorizeChemicalCategory(fullText) : ''),
  };
};

const parsePdfBuffer = async (buffer) => {
  const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.js');
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buffer) }).promise;
  const allRows = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();

    // Collect text items with positions, skip empties
    const textItems = content.items
      .filter(item => item.str.trim())
      .map(item => ({ str: item.str, x: item.transform[4], y: item.transform[5] }));

    // Sort by Y descending (top of page first)
    textItems.sort((a, b) => b.y - a.y);

    // Group into rows with 3-point Y tolerance (fixes items split across Y-coords)
    let groupItems = [];
    let groupY = null;
    for (const item of textItems) {
      if (groupY !== null && Math.abs(item.y - groupY) > 3) {
        const text = groupItems.sort((a, b) => a.x - b.x).map(it => it.str).join(' ').trim();
        if (text) allRows.push(text);
        groupItems = [];
        groupY = null;
      }
      groupItems.push(item);
      if (groupY === null) groupY = item.y;
    }
    if (groupItems.length > 0) {
      const text = groupItems.sort((a, b) => a.x - b.x).map(it => it.str).join(' ').trim();
      if (text) allRows.push(text);
    }
  }

  return { allRows };
};

const parsePool360Rows = (allRows, savedMappings) => {
  const items = [];
  // Flexible product code: line# then PREFIX-DIGITS-DIGITS
  const productRe = /(\d+)\s+([A-Z][A-Z0-9]*-\d+-\d+)/;
  // Expanded UOM codes
  const uomCodes = 'EA|CS|BX|BG|PL|BK|GL|DZ|CT|RL|PR|ST|PK|JR|DR|TB|BT|CN|PC|SF|LF|HD|KT';
  // Primary: UOM + open + ordered + shipped + backorder + unitPrice + totalPrice
  const uomRe = new RegExp(`(${uomCodes})\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+([\\d.]+)\\s+([\\d.]+)`);
  // Fallback: UOM + ordered + shipped + unitPrice + totalPrice (open/backorder omitted)
  const uomFallback = new RegExp(`(${uomCodes})\\s+(\\d+)\\s+(\\d+)\\s+([\\d.]+)\\s+([\\d.]+)`);

  for (let i = 0; i < allRows.length; i++) {
    const row = allRows[i];
    const productMatch = row.match(productRe);
    if (!productMatch) continue;

    // Try UOM on same row first
    let uomMatch = row.match(uomRe);
    let uomRow = row;
    let skipNext = false;

    // If not found, try combining with next row (PDF may split across Y-coords)
    if (!uomMatch && i + 1 < allRows.length) {
      const combined = row + ' ' + allRows[i + 1];
      uomMatch = combined.match(uomRe);
      if (uomMatch) { uomRow = combined; skipNext = true; }
    }

    // Fallback: fewer quantity columns
    if (!uomMatch) {
      const fb = row.match(uomFallback);
      if (fb) {
        uomMatch = [fb[0], fb[1], '0', fb[2], fb[3], '0', fb[4], fb[5]];
        uomRow = row;
      }
    }
    if (!uomMatch && i + 1 < allRows.length) {
      const combined = row + ' ' + allRows[i + 1];
      const fb = combined.match(uomFallback);
      if (fb) {
        uomMatch = [fb[0], fb[1], '0', fb[2], fb[3], '0', fb[4], fb[5]];
        uomRow = combined; skipNext = true;
      }
    }

    if (!uomMatch) continue;

    // Extract catalog info: text between product code and UOM code
    const codeEnd = uomRow.indexOf(productMatch[2]) + productMatch[2].length;
    const uomStart = uomRow.indexOf(uomMatch[1], codeEnd);
    const catalogInfo = (uomStart > codeEnd) ? uomRow.substring(codeEnd, uomStart).trim() : '';

    // Description from subsequent row(s)
    let description = '';
    const descStart = skipNext ? i + 2 : i + 1;
    for (let j = descStart; j < Math.min(descStart + 3, allRows.length); j++) {
      const descRow = allRows[j].trim();
      if (!descRow || descRow.match(productRe)) break;
      description = descRow.replace(/\s+[A-Z]-\d{2}-[A-Z]\s*$/, '').trim();
      if (description) break;
    }

    const savedMapping = savedMappings?.[productMatch[2]];
    uomMatch.lineNum = productMatch[1];
    items.push(buildPool360Item(productMatch[2], catalogInfo, description, uomMatch, savedMapping));
    if (skipNext) i++;
  }
  return items;
};

// POST /api/process-pool360 — Auto-import endpoint
app.post('/api/process-pool360', async (req, res) => {
  try {
    if (!supabase) {
      return res.status(500).json({ error: 'Supabase not configured on server' });
    }

    const apiKey = req.headers['x-api-key'];
    const { orgId, pdfBase64 } = req.body;

    if (!apiKey || !orgId || !pdfBase64) {
      return res.status(400).json({ error: 'Missing required fields: orgId, pdfBase64, X-API-Key header' });
    }

    // Validate API key against org settings
    const { data: org, error: orgError } = await supabase
      .from('organizations')
      .select('settings')
      .eq('id', orgId)
      .single();

    if (orgError || !org) {
      return res.status(404).json({ error: 'Organization not found' });
    }

    const storedKey = org.settings?.pool360ImportKey;
    if (!storedKey || !apiKey || storedKey.length !== apiKey.length ||
        !crypto.timingSafeEqual(Buffer.from(storedKey), Buffer.from(apiKey))) {
      return res.status(401).json({ error: 'Invalid API key' });
    }

    // Parse the PDF
    const pdfBuffer = Buffer.from(pdfBase64, 'base64');
    const { allRows } = await parsePdfBuffer(pdfBuffer);

    // Load saved mappings and import history
    const savedMappings = org.settings?.pool360Mappings || {};
    const importHistory = org.settings?.pool360ImportHistory || [];

    // Parse rows with catalog info extraction and product code categorization
    const parsedItems = parsePool360Rows(allRows, savedMappings);

    if (parsedItems.length === 0) {
      console.log(`Pool360: extracted ${allRows.length} text rows but found 0 line items`);
      if (allRows.length > 0) console.log('Pool360 first 5 rows:', allRows.slice(0, 5));
      return res.json({ success: true, message: `No line items found in PDF (${allRows.length} text rows extracted)`, imported: { chemicals: 0, wearItems: 0 }, debugRowCount: allRows.length });
    }

    // Date gate: only auto-import orders from 2026 onwards
    // Look for date patterns in the raw text rows (e.g., "01/15/2026", "2026-01-15", "Jan 15, 2026")
    let orderYear = null;
    for (const row of allRows.slice(0, 20)) {
      const mdyMatch = row.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](20\d{2})/);
      if (mdyMatch) { orderYear = parseInt(mdyMatch[3]); break; }
      const isoMatch = row.match(/(20\d{2})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
      if (isoMatch) { orderYear = parseInt(isoMatch[1]); break; }
      const textMatch = row.match(/(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+\d{1,2},?\s+(20\d{2})/i);
      if (textMatch) { orderYear = parseInt(textMatch[1]); break; }
    }
    if (orderYear && orderYear < 2026) {
      return res.json({ success: true, skipped: true, message: `Order is from ${orderYear} — only 2026+ orders are auto-imported. Use manual import for older receipts.`, imported: { chemicals: 0, wearItems: 0 } });
    }

    // Dedup check: hash the order and compare against import history
    // Include the invoice/header text so a legitimate identical reorder is not mistaken
    // for the prior order merely because it contains the same SKUs and quantities.
    const orderStr = `${allRows.slice(0, 30).join('|')}::${parsedItems.map(i => `${i.productCode}:${i.shippedQty}:${i.totalPrice}`).sort().join('|')}`;
    const hashKey = 'p360_' + crypto.createHash('sha256').update(orderStr).digest('hex').slice(0, 12);
    const existingImport = importHistory.find(h => h.hash === hashKey);
    if (existingImport) {
      return res.json({ success: true, skipped: true, message: `Already imported on ${existingImport.date} (${existingImport.itemCount} items)`, imported: { chemicals: 0, wearItems: 0 } });
    }

    // Categorize and import
    let chemCount = 0, wearCount = 0;

    // Fetch existing inventory (default to [] to prevent null pointer)
    const { data: existingChemicals_ } = await supabase
      .from('chemical_inventory')
      .select('*')
      .eq('org_id', orgId);
    const existingChemicals = existingChemicals_ || [];

    const { data: existingWearItems_ } = await supabase
      .from('wear_items')
      .select('*')
      .eq('org_id', orgId);
    const existingWearItems = existingWearItems_ || [];

    for (const item of parsedItems) {
      const itemType = item.itemType;
      const itemName = item.itemName;
      const conversionFactor = item.conversionFactor;

      if (itemType === 'chemical') {
        const actualQty = item.shippedQty * conversionFactor;
        const costPerUnit = conversionFactor > 1 ? item.unitPrice / conversionFactor : item.unitPrice;
        const usageUnit = item.usageUnit;

        const existing = (existingChemicals || []).find(c =>
          c.name.toLowerCase() === itemName.toLowerCase()
        );

        if (existing) {
          existing.quantity = (existing.quantity || 0) + actualQty;
          await supabase.from('chemical_inventory').update({
            quantity: existing.quantity,
            cost_per_unit: costPerUnit,
          }).eq('id', existing.id);
        } else {
          const { data: inserted } = await supabase.from('chemical_inventory').insert({
            org_id: orgId,
            name: itemName,
            category: item.category || '',
            quantity: actualQty,
            unit: usageUnit,
            cost_per_unit: costPerUnit,
            supplier: 'Pool360/SCP',
          }).select().single();
          // Track newly inserted item so same-named items later in this loop don't duplicate
          if (inserted) existingChemicals.push(inserted);
        }
        chemCount++;
      } else {
        // Calculate actual quantity for wear items (cases/packs expand to individual units)
        const actualWearQty = item.shippedQty * conversionFactor;
        const wearCostPerUnit = conversionFactor > 1 ? item.unitPrice / conversionFactor : item.unitPrice;

        const existingWear = (existingWearItems || []).find(w =>
          w.name.toLowerCase() === itemName.toLowerCase()
        );
        if (existingWear) {
          const existingStock = existingWear.stock_quantity || 0;
          existingWear.stock_quantity = existingStock + actualWearQty;
          let { error: wearUpdateError } = await supabase.from('wear_items').update({
            price: wearCostPerUnit,
            stock_quantity: existingWear.stock_quantity,
            description: `Pool360: ${item.productCode} | ${actualWearQty} ${item.usageUnit}`,
            item_type: item.inventoryType,
            unit: item.usageUnit || 'each',
            product_code: item.productCode,
            supplier: 'Pool360/SCP',
          }).eq('id', existingWear.id);
          if (wearUpdateError && /item_type|product_code|wear_items.*unit|wear_items.*supplier|schema cache/i.test(wearUpdateError.message || '')) {
            ({ error: wearUpdateError } = await supabase.from('wear_items').update({
              price: wearCostPerUnit, stock_quantity: existingWear.stock_quantity,
              description: `Pool360: ${item.productCode} | ${actualWearQty} ${item.usageUnit}`,
            }).eq('id', existingWear.id));
          }
          if (wearUpdateError) throw wearUpdateError;
        } else {
          const extendedWearRow = {
            org_id: orgId,
            name: itemName,
            price: wearCostPerUnit,
            stock_quantity: actualWearQty,
            description: `Pool360: ${item.productCode} | ${actualWearQty} ${item.usageUnit}`,
            item_type: item.inventoryType,
            unit: item.usageUnit || 'each',
            product_code: item.productCode,
            supplier: 'Pool360/SCP',
          };
          let { data: insertedWear, error: wearInsertError } = await supabase.from('wear_items').insert(extendedWearRow).select().single();
          if (wearInsertError && /item_type|product_code|wear_items.*unit|wear_items.*supplier|schema cache/i.test(wearInsertError.message || '')) {
            const { item_type, unit, product_code, supplier, ...legacyWearRow } = extendedWearRow;
            ({ data: insertedWear, error: wearInsertError } = await supabase.from('wear_items').insert(legacyWearRow).select().single());
          }
          if (wearInsertError) throw wearInsertError;
          if (insertedWear) existingWearItems.push(insertedWear);
        }
        wearCount++;
      }
    }

    // Record import in history to prevent future duplicates
    const newHistory = [...importHistory, { hash: hashKey, date: new Date().toISOString(), itemCount: parsedItems.length }];
    // Re-read immediately before the settings write so a payment webhook or frontend
    // settings change that landed during PDF parsing is not overwritten by this import.
    const { data: latestOrg } = await supabase.from('organizations').select('settings').eq('id', orgId).single();
    await supabase.from('organizations').update({
      settings: { ...(latestOrg?.settings || org.settings || {}), pool360ImportHistory: newHistory },
    }).eq('id', orgId);

    res.json({
      success: true,
      message: `Imported ${chemCount} chemical(s) and ${wearCount} wear item(s)`,
      imported: { chemicals: chemCount, wearItems: wearCount },
      totalParsed: parsedItems.length,
    });

  } catch (error) {
    console.error('Pool360 auto-import error:', error);
    const safeMessage = process.env.NODE_ENV === 'production' ? 'Internal server error' : error.message;
    res.status(500).json({ error: 'Failed to process Pool360 PDF', message: safeMessage });
  }
});

// ============================================================
// AI Tech Diagnostic Assistant (RAG)
// ============================================================

const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-4-6';
const EMBEDDING_MODEL = 'text-embedding-3-small';
const MAX_CONTEXT_CHUNKS = 5;
const MAX_IMAGE_DIMENSION = 1568;
const SIMILARITY_THRESHOLD = 0.3;

// Initialize AI clients (lazy — only if env vars are set)
const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }) : null;
const openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;

// Multer for image uploads (in-memory, max 10MB)
const techAssistUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    cb(null, allowed.includes(file.mimetype));
  },
});

const TECH_ASSIST_SYSTEM_PROMPT = `You are the Pool Authority AI Diagnostic Assistant, built for professional pool service technicians in the field.

ROLE: You help techs diagnose and fix pool equipment problems using your knowledge base of equipment manuals, troubleshooting guides, and field experience.

GUIDELINES:
- Be direct and practical — techs are standing in front of the equipment right now
- Lead with the most likely cause and fix, then list alternatives
- If an image is provided, analyze it closely for visible damage, wear, error codes, model numbers, or unusual conditions
- Reference specific part numbers when you can
- Always mention safety considerations (electrical, gas, chemical)
- If you identify the equipment make/model from the image, say so
- If you're not confident in a diagnosis, say so clearly — don't guess on safety-critical items
- Use plain language, not marketing speak
- If the issue is beyond field repair, say so and recommend what to tell the customer

FORMAT:
- Start with your assessment (1-2 sentences)
- Then give step-by-step diagnostic/repair instructions
- End with "If that doesn't resolve it:" and list next steps

KNOWLEDGE CONTEXT:
The following are relevant excerpts from our knowledge base. Use them to ground your response, but also apply general pool service knowledge:

{context}`;

async function getQueryEmbedding(text) {
  const response = await openai.embeddings.create({
    model: EMBEDDING_MODEL,
    input: text,
  });
  return response.data[0].embedding;
}

async function searchKnowledge(embedding, filters = {}) {
  const { data, error } = await supabase.rpc('match_knowledge', {
    query_embedding: embedding,
    match_count: MAX_CONTEXT_CHUNKS,
    match_threshold: SIMILARITY_THRESHOLD,
    filter_manufacturer: filters.manufacturer || null,
    filter_equipment: filters.equipment || null,
    filter_source_type: filters.source_type || null,
  });
  if (error) {
    console.error('Knowledge search error:', error);
    return [];
  }
  return data || [];
}

async function processImage(imageBuffer) {
  try {
    const image = sharp(imageBuffer);
    const metadata = await image.metadata();
    console.log(`Processing image: ${metadata.width}x${metadata.height} ${metadata.format}`);
    let processed = image;
    if (metadata.width > MAX_IMAGE_DIMENSION || metadata.height > MAX_IMAGE_DIMENSION) {
      processed = image.resize(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION, {
        fit: 'inside',
        withoutEnlargement: true,
      });
    }
    const buffer = await processed.jpeg({ quality: 85 }).toBuffer();
    console.log(`Image processed: ${(buffer.length / 1024).toFixed(0)}KB base64`);
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/jpeg',
        data: buffer.toString('base64'),
      },
    };
  } catch (err) {
    console.error('Image processing failed:', err.message);
    throw new Error(`Failed to process image: ${err.message}`);
  }
}

function formatContext(chunks) {
  if (chunks.length === 0) {
    return 'No specific matches found in the knowledge base. Use your general pool service expertise.';
  }
  return chunks
    .map((chunk, i) => {
      const source = [chunk.source_title, chunk.manufacturer, chunk.model_name]
        .filter(Boolean).join(' — ');
      return `--- Source ${i + 1}: ${source} (${Math.round(chunk.similarity * 100)}% match) ---\n${chunk.content}`;
    })
    .join('\n\n');
}

// POST /api/tech-assist — Main diagnostic endpoint
app.post('/api/tech-assist', rateLimit(20, 60000), optionalAuth, techAssistUpload.single('image'), async (req, res) => {
  try {
    if (!anthropic || !openai) {
      return res.status(500).json({ error: 'AI not configured. Set ANTHROPIC_API_KEY and OPENAI_API_KEY.' });
    }
    if (!supabase) {
      return res.status(500).json({ error: 'Supabase not configured.' });
    }

    const { question, manufacturer, equipment, conversation_history } = req.body;
    if (!question || question.trim().length === 0) {
      return res.status(400).json({ error: 'Question is required' });
    }

    console.log(`[tech-assist] Question: "${question.slice(0, 80)}..." | Image: ${!!req.file} | History: ${conversation_history ? 'yes' : 'no'}`);

    // 1. Generate embedding for the question
    const embedding = await getQueryEmbedding(question);
    console.log('[tech-assist] Embedding generated');

    // 2. Search knowledge base
    const knowledgeChunks = await searchKnowledge(embedding, {
      manufacturer: manufacturer || null,
      equipment: equipment || null,
    });

    // 3. Build context
    const contextStr = formatContext(knowledgeChunks);
    const systemPrompt = TECH_ASSIST_SYSTEM_PROMPT.replace('{context}', contextStr);
    console.log(`[tech-assist] Knowledge chunks: ${knowledgeChunks.length}`);

    // 4. Build message content (text + optional image)
    const userContent = [];
    if (req.file) {
      const imageContent = await processImage(req.file.buffer);
      userContent.push(imageContent);
    }
    userContent.push({ type: 'text', text: question });

    // 5. Build messages array (support multi-turn conversation)
    const messages = [];
    if (conversation_history) {
      try {
        const history = JSON.parse(conversation_history);
        // Sanitize: only allow user/assistant roles with string content (prevent prompt injection).
        // Cap to the last 12 turns and clamp each message so a caller can't stuff ~250K tokens of
        // history into one request and run up the Anthropic/OpenAI bill.
        if (Array.isArray(history)) {
          for (const msg of history.slice(-12)) {
            if (msg && ['user', 'assistant'].includes(msg.role) && typeof msg.content === 'string') {
              messages.push({ role: msg.role, content: msg.content.slice(0, 4000) });
            }
          }
        }
      } catch (e) { /* ignore malformed history */ }
    }
    messages.push({ role: 'user', content: userContent });
    console.log(`[tech-assist] Calling Claude (${CLAUDE_MODEL})...`);

    // 6. Call Claude (with timeout to prevent indefinite hangs)
    const AI_TIMEOUT = 60000; // 60 seconds
    let timeoutTimer;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutTimer = setTimeout(() => reject(new Error('AI_TIMEOUT')), AI_TIMEOUT);
    });
    let response;
    try {
      response = await Promise.race([
        anthropic.messages.create({
          model: CLAUDE_MODEL,
          max_tokens: 2048,
          system: systemPrompt,
          messages: messages,
        }),
        timeoutPromise,
      ]);
    } catch (apiErr) {
      if (apiErr.message === 'AI_TIMEOUT') {
        console.error('[tech-assist] Claude API timed out after 60s');
        return res.status(504).json({ error: 'AI response timed out. Try again with a shorter question or without an image.' });
      }
      throw apiErr;
    } finally {
      clearTimeout(timeoutTimer);
    }
    console.log(`[tech-assist] Claude responded: ${response.usage.input_tokens} in / ${response.usage.output_tokens} out`);

    const assistantMessage = response.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n');

    // 7. Log the diagnostic session (async, don't block response)
    supabase
      .from('diagnostic_sessions')
      .insert({
        question: question,
        has_image: !!req.file,
        response: assistantMessage,
        knowledge_ids: knowledgeChunks.map(c => c.id),
        equipment_tag: equipment || null,
        tech_id: req.user?.id || null,
      })
      .then(({ error }) => {
        if (error) console.error('Failed to log diagnostic session:', error);
      });

    // 8. Return response
    res.json({
      response: assistantMessage,
      sources: knowledgeChunks.map(c => ({
        title: c.source_title,
        manufacturer: c.manufacturer,
        equipment: c.equipment,
        model: c.model_name,
        similarity: Math.round(c.similarity * 100),
      })),
      usage: {
        input_tokens: response.usage.input_tokens,
        output_tokens: response.usage.output_tokens,
      },
    });

  } catch (error) {
    console.error('Tech assist error:', error);
    res.status(500).json({ error: 'Diagnostic assistant error', message: error.message });
  }
});

// POST /api/tech-assist/rate — Rate a diagnostic session
app.post('/api/tech-assist/rate', optionalAuth, async (req, res) => {
  try {
    if (!supabase) return res.status(500).json({ error: 'Supabase not configured' });
    const { session_id, rating, resolved } = req.body;
    if (!session_id || typeof rating !== 'number' || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'Invalid rating data. session_id required, rating must be 1-5.' });
    }
    const query = supabase
      .from('diagnostic_sessions')
      .update({ rating, resolved: !!resolved })
      .eq('id', session_id);
    // If user is authenticated, only allow rating own sessions
    if (req.user) query.eq('tech_id', req.user.id);
    const { error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ---------------------------------------------------------------------------
// Knowledge Base PDF Upload — POST /api/knowledge/upload-pdf
// ---------------------------------------------------------------------------
const CHUNK_SIZE = 1500;
const CHUNK_OVERLAP = 200;
const EMBED_BATCH_SIZE = 50;

function chunkText(text, maxLength = CHUNK_SIZE, overlap = CHUNK_OVERLAP) {
  if (text.length <= maxLength) return [text];
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = start + maxLength;
    if (end < text.length) {
      const lastPeriod = text.lastIndexOf('.', end);
      const lastNewline = text.lastIndexOf('\n', end);
      const breakPoint = Math.max(lastPeriod, lastNewline);
      if (breakPoint > start + maxLength * 0.5) end = breakPoint + 1;
    }
    chunks.push(text.slice(start, end).trim());
    start = end - overlap;
  }
  return chunks.filter(c => c.length > 50); // Skip tiny chunks
}

function detectManufacturer(text) {
  const t = text.toLowerCase();
  const brands = [
    { key: 'pentair', patterns: ['pentair', 'intelliflo', 'intellichlor', 'intellicenter', 'mastertemp', 'superflow', 'whisperflo', 'easytouch', 'screenlogic'] },
    { key: 'hayward', patterns: ['hayward', 'aquarite', 'aqua rite', 'pro-grid', 'progrid', 'super pump', 'tristar', 'ecostar', 'omnilogic', 'swimpure'] },
    { key: 'jandy', patterns: ['jandy', 'zodiac', 'aqualink', 'stealth', 'flopro', 'laars', 'polaris'] },
    { key: 'raypak', patterns: ['raypak'] },
    { key: 'sta-rite', patterns: ['sta-rite', 'starite', 'max-e-therm', 'intellipro'] },
    { key: 'polaris', patterns: ['polaris'] },
    { key: 'waterway', patterns: ['waterway'] },
    { key: 'jacuzzi', patterns: ['jacuzzi'] },
  ];
  for (const brand of brands) {
    if (brand.patterns.some(p => t.includes(p))) return brand.key;
  }
  return null;
}

function detectEquipment(text) {
  const t = text.toLowerCase();
  const types = [
    { key: 'pump', patterns: ['pump', 'impeller', 'motor', 'priming', 'suction', 'gpm', 'flow rate'] },
    { key: 'filter', patterns: ['filter', 'cartridge', 'de grid', 'backwash', 'sand filter', 'multiport'] },
    { key: 'heater', patterns: ['heater', 'heat pump', 'burner', 'ignit', 'btu', 'thermostat', 'pilot', 'gas valve'] },
    { key: 'chlorinator', patterns: ['chlorinator', 'salt cell', 'salt chlor', 'aquarite', 'intellichlor', 'swg', 'salt water'] },
    { key: 'automation', patterns: ['automation', 'controller', 'aqualink', 'easytouch', 'intellicenter', 'omnilogic', 'screenlogic'] },
    { key: 'cleaner', patterns: ['cleaner', 'sweep', 'polaris', 'robot', 'suction cleaner', 'pressure cleaner'] },
    { key: 'light', patterns: ['pool light', 'spa light', 'led light', 'fiber optic', 'nicheless'] },
  ];
  for (const type of types) {
    if (type.patterns.some(p => t.includes(p))) return type.key;
  }
  return null;
}

function detectTags(text) {
  const t = text.toLowerCase();
  const tagMap = {
    'error-code': ['error code', 'fault code', 'diagnostic code', 'e0', 'err'],
    'noise': ['noise', 'grinding', 'screeching', 'humming', 'vibrat'],
    'leak': ['leak', 'drip', 'seep', 'water loss'],
    'prime': ['prime', 'priming', 'air lock', 'lost prime'],
    'pressure': ['pressure', 'psi', 'high pressure', 'low pressure'],
    'wiring': ['wiring', 'wire', 'electrical', 'voltage', 'amp'],
    'installation': ['install', 'setup', 'plumb', 'mounting'],
    'maintenance': ['maintenance', 'service', 'clean', 'inspect'],
    'chemistry': ['chemistry', 'chlorine', 'ph', 'alkalinity', 'calcium', 'cya'],
  };
  const tags = [];
  for (const [tag, patterns] of Object.entries(tagMap)) {
    if (patterns.some(p => t.includes(p))) tags.push(tag);
  }
  return tags;
}

// ---------------------------------------------------------------------------
// File text extraction — supports PDF, DOCX, XLSX, CSV, TXT, HTML, images
// ---------------------------------------------------------------------------
async function extractTextFromFile(buffer, mimetype, filename) {
  const ext = (filename || '').toLowerCase().split('.').pop();

  // PDF — use pdfjs-dist (same as Pool360 import)
  if (mimetype === 'application/pdf' || ext === 'pdf') {
    try {
      const { allRows } = await parsePdfBuffer(buffer);
      return allRows.join('\n');
    } catch (e) {
      console.error('PDF parse error:', e.message);
      return '';
    }
  }

  // Word (.docx)
  if (mimetype === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || ext === 'docx') {
    const result = await mammoth.extractRawText({ buffer });
    return result.value;
  }

  // Excel (.xlsx, .xls)
  if (mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      mimetype === 'application/vnd.ms-excel' || ext === 'xlsx' || ext === 'xls') {
    const workbook = XLSX.read(buffer, { type: 'buffer' });
    const texts = [];
    for (const sheetName of workbook.SheetNames) {
      const sheet = workbook.Sheets[sheetName];
      const csv = XLSX.utils.sheet_to_csv(sheet);
      if (csv.trim()) texts.push(`--- Sheet: ${sheetName} ---\n${csv}`);
    }
    return texts.join('\n\n');
  }

  // CSV
  if (mimetype === 'text/csv' || ext === 'csv') {
    return buffer.toString('utf-8');
  }

  // HTML
  if (mimetype === 'text/html' || ext === 'html' || ext === 'htm') {
    const html = buffer.toString('utf-8');
    // Strip tags, decode entities, clean up whitespace
    return html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&[a-z]+;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Plain text (.txt, .md, .log, .rtf, .xml, .json)
  if (mimetype?.startsWith('text/') || ['txt', 'md', 'log', 'rtf', 'xml', 'json', 'cfg', 'ini'].includes(ext)) {
    return buffer.toString('utf-8');
  }

  // Images — use Claude vision to extract text
  if (mimetype?.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tiff'].includes(ext)) {
    if (!anthropic) throw new Error('Image text extraction requires ANTHROPIC_API_KEY');
    // Resize if needed
    let imgBuffer = buffer;
    let mediaType = mimetype || 'image/jpeg';
    try {
      const img = sharp(buffer);
      const meta = await img.metadata();
      if (meta.width > 2000 || meta.height > 2000) {
        imgBuffer = await img.resize(2000, 2000, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
        mediaType = 'image/jpeg';
      }
    } catch (e) { /* use original buffer */ }

    const response = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 4096,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mediaType, data: imgBuffer.toString('base64') } },
          { type: 'text', text: 'Extract ALL text from this image. Include every word, number, label, model number, part number, specification, and instruction you can read. Format it as clean readable text. If this is a wiring diagram or schematic, describe the connections and components.' }
        ]
      }]
    });
    return response.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
  }

  throw new Error(`Unsupported file type: ${ext || mimetype}. Supported: PDF, DOCX, XLSX, CSV, TXT, HTML, MD, images (JPG/PNG/WEBP)`);
}

// ---------------------------------------------------------------------------
// ZIP extraction — recursively unzips and returns flat list of {name, buffer}
// ---------------------------------------------------------------------------
const SUPPORTED_EXTENSIONS = new Set(['pdf','docx','xlsx','xls','csv','txt','html','htm','md','log','rtf','xml','json','cfg','ini','jpg','jpeg','png','webp','gif','bmp','tiff','zip']);

const MAX_ZIP_DEPTH = 3;
const MAX_EXTRACTED_SIZE = 50 * 1024 * 1024; // 50MB max total extracted size
const MAX_ZIP_FILE_COUNT = 500; // Max files in a single ZIP

async function extractFilesFromZip(buffer, depth = 0, totalSize = { bytes: 0 }) {
  if (depth > MAX_ZIP_DEPTH) throw new Error('ZIP nesting too deep (max 3 levels)');
  const zip = await JSZip.loadAsync(buffer);
  const files = [];
  let fileCount = 0;
  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    // Skip macOS resource forks and hidden files
    if (path.startsWith('__MACOSX') || path.startsWith('.') || path.includes('/.')) continue;
    const ext = path.split('.').pop().toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(ext)) continue;
    fileCount++;
    if (fileCount > MAX_ZIP_FILE_COUNT) {
      throw new Error(`ZIP contains too many files (max ${MAX_ZIP_FILE_COUNT})`);
    }
    const buf = await entry.async('nodebuffer');
    totalSize.bytes += buf.length;
    if (totalSize.bytes > MAX_EXTRACTED_SIZE) {
      throw new Error(`Extracted content exceeds ${MAX_EXTRACTED_SIZE / 1024 / 1024}MB limit`);
    }
    if (ext === 'zip') {
      // Recursively unzip nested zips
      const nested = await extractFilesFromZip(buf, depth + 1, totalSize);
      files.push(...nested);
    } else {
      files.push({ name: path.split('/').pop(), buffer: buf, ext });
    }
  }
  return files;
}

// Guess mimetype from extension
function mimeFromExt(ext) {
  const map = {
    pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel',
    csv: 'text/csv', txt: 'text/plain', html: 'text/html', htm: 'text/html', md: 'text/plain',
    log: 'text/plain', rtf: 'text/plain', xml: 'text/xml', json: 'application/json',
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
    bmp: 'image/bmp', tiff: 'image/tiff',
  };
  return map[ext] || 'application/octet-stream';
}

// Process a single file → returns { title, chunks[], metadata }
async function processFileForKB(buffer, mimetype, filename) {
  console.log(`KB processing: ${filename} | mime: ${mimetype} | size: ${buffer.length} bytes`);
  const fullText = await extractTextFromFile(buffer, mimetype, filename);
  console.log(`KB extracted: ${filename} → ${fullText.length} chars`);
  if (fullText.length < 50) return null;
  const title = filename.replace(/\.[^.]+$/, '');
  const chunks = chunkText(fullText);
  return {
    title,
    chunks,
    manufacturer: detectManufacturer(fullText),
    equipment: detectEquipment(fullText),
    tags: detectTags(fullText),
    filename,
    mimetype,
    textLength: fullText.length,
  };
}

// Multer for knowledge base uploads (in-memory, max 50MB for zips)
const kbUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

// In-memory job tracker for background KB processing
const kbJobs = new Map();

app.post('/api/knowledge/upload', rateLimit(5, 60000), authenticateUser, kbUpload.single('file'), async (req, res) => {
  try {
    if (!openai) return res.status(500).json({ error: 'OpenAI not configured (set OPENAI_API_KEY)' });
    if (!supabase) return res.status(500).json({ error: 'Supabase not configured' });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const ext = (req.file.originalname || '').split('.').pop().toLowerCase();
    const isZip = ext === 'zip' || req.file.mimetype === 'application/zip' || req.file.mimetype === 'application/x-zip-compressed';

    // 1. Build list of files to process
    let fileList;
    if (isZip) {
      const extracted = await extractFilesFromZip(req.file.buffer);
      if (extracted.length === 0) return res.status(400).json({ error: 'ZIP contained no supported files' });
      fileList = extracted.map(f => ({ buffer: f.buffer, mimetype: mimeFromExt(f.ext), filename: f.name }));
    } else {
      fileList = [{ buffer: req.file.buffer, mimetype: req.file.mimetype, filename: req.file.originalname }];
    }

    // Generate a job ID and respond immediately
    const jobId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    kbJobs.set(jobId, { status: 'processing', filename: req.file.originalname, startedAt: Date.now() });

    // Respond right away so Render doesn't timeout
    res.json({ success: true, jobId, message: `Processing ${fileList.length} file(s) in background...`, status: 'processing' });

    // Process in background (after response sent)
    processKBFiles(jobId, fileList).catch(err => {
      console.error('KB background processing error:', err);
      kbJobs.set(jobId, { status: 'error', error: err.message });
      // Clean up failed jobs after 10 minutes (prevent memory leak)
      setTimeout(() => kbJobs.delete(jobId), 10 * 60 * 1000);
    });

  } catch (error) {
    console.error('Knowledge upload error:', error);
    res.status(500).json({ error: 'Failed to process file', message: error.message });
  }
});

// Background KB file processing
async function processKBFiles(jobId, fileList) {
  const results = [];
  const errors = [];
  const CONCURRENCY = 5;
  for (let i = 0; i < fileList.length; i += CONCURRENCY) {
    const batch = fileList.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.allSettled(
      batch.map(f => processFileForKB(f.buffer, f.mimetype, f.filename))
    );
    for (let j = 0; j < batchResults.length; j++) {
      if (batchResults[j].status === 'fulfilled' && batchResults[j].value) {
        results.push(batchResults[j].value);
      } else if (batchResults[j].status === 'rejected') {
        errors.push({ file: batch[j].filename, error: batchResults[j].reason?.message || 'Unknown error' });
      }
    }
  }

  if (results.length === 0) {
    kbJobs.set(jobId, { status: 'error', error: 'No readable text found in uploaded file(s)', errors });
    return;
  }

  // Collect ALL chunks, embed, insert
  const allChunkMeta = [];
  for (let fi = 0; fi < results.length; fi++) {
    for (const chunk of results[fi].chunks) {
      allChunkMeta.push({ text: chunk, fileIdx: fi });
    }
  }

  kbJobs.set(jobId, { status: 'embedding', filesProcessed: results.length, totalChunks: allChunkMeta.length });

  const allTexts = allChunkMeta.map(c => c.text);
  const allEmbeddings = [];
  const BIG_BATCH = 200;
  for (let i = 0; i < allTexts.length; i += BIG_BATCH) {
    const batch = allTexts.slice(i, i + BIG_BATCH);
    const response = await openai.embeddings.create({ model: EMBEDDING_MODEL, input: batch });
    allEmbeddings.push(...response.data.map(item => item.embedding));
  }

  const insertRows = allChunkMeta.map((cm, i) => {
    const file = results[cm.fileIdx];
    return {
      content: cm.text,
      embedding: allEmbeddings[i],
      source_type: 'manual',
      manufacturer: file.manufacturer,
      equipment: file.equipment,
      model_name: null,
      tags: file.tags,
      source_title: file.title,
      source_url: null,
      metadata: { filename: file.filename, fileType: file.mimetype },
    };
  });

  let inserted = 0;
  const INSERT_BATCH = 500;
  for (let i = 0; i < insertRows.length; i += INSERT_BATCH) {
    const batch = insertRows.slice(i, i + INSERT_BATCH);
    const { error } = await supabase.from('knowledge_base').insert(batch);
    if (error) { console.error('KB insert error:', error.message); continue; }
    inserted += batch.length;
  }

  const totalChars = results.reduce((sum, r) => sum + r.textLength, 0);
  kbJobs.set(jobId, {
    status: 'done',
    message: `Ingested ${results.length} file(s) — ${inserted} chunks (${Math.round(totalChars / 1000)}k chars)`,
    filesProcessed: results.length,
    chunks: inserted,
    files: results.map(r => ({ title: r.title, chunks: r.chunks.length, manufacturer: r.manufacturer, equipment: r.equipment })),
    errors: errors.length > 0 ? errors : undefined,
  });

  // Clean up job after 10 minutes
  setTimeout(() => kbJobs.delete(jobId), 10 * 60 * 1000);
}

// Poll job status
app.get('/api/knowledge/job/:jobId', async (req, res) => {
  const job = kbJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found or expired' });
  res.json(job);
});

// GET /api/knowledge/stats — Get knowledge base stats
app.get('/api/knowledge/stats', async (req, res) => {
  try {
    if (!supabase) return res.status(500).json({ error: 'Supabase not configured' });
    const { data, error } = await supabase
      .from('knowledge_base')
      .select('id, source_title, manufacturer, equipment, source_type, created_at');
    if (error) return res.status(500).json({ error: error.message });

    // Group by source_title
    const sources = {};
    for (const row of (data || [])) {
      const key = row.source_title || 'Unknown';
      if (!sources[key]) {
        sources[key] = { title: key, chunks: 0, manufacturer: row.manufacturer, equipment: row.equipment, source_type: row.source_type, created_at: row.created_at };
      }
      sources[key].chunks++;
    }

    res.json({ total_chunks: (data || []).length, sources: Object.values(sources) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// Email Endpoints
// ============================================================

app.use('/api/leads', require('./lib/leadRoutes').createLeadRoutes({ supabase, authenticateUser, rateLimit }));

// POST /api/send-email — Generic email (used for contracts, water test results)
app.post('/api/send-email', rateLimit(10, 60000), authenticateUser, async (req, res) => {
  try {
    const { to, subject, html, from } = req.body;
    if (!to || !subject || !html) {
      return res.status(400).json({ error: 'Missing required fields: to, subject, html' });
    }
    await sendEmail(to, subject, html, from);
    res.json({ success: true, message: `Email sent to ${to}` });
  } catch (error) {
    console.error('Send email error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /send-invoice — Monthly invoice & payment reminder emails
app.post('/send-invoice', rateLimit(10, 60000), authenticateUser, async (req, res) => {
  try {
    const { to, template, data, companySettings, paymentLink, attachment } = req.body;
    if (!to || !template) {
      return res.status(400).json({ error: 'Missing required fields: to, template' });
    }

    const companyName = companySettings?.companyName || 'Pool Authority';
    const allData = {
      ...data,
      company_name: companyName,
      owner_name: companySettings?.ownerName || '',
      company_phone: companySettings?.phone || '',
      company_email: companySettings?.email || '',
    };
    const subject = processTemplate(template.subject, allData);
    let body = processTemplate(template.body, allData);

    // If template didn't include {{payment_link}} placeholder, append it as fallback
    if (paymentLink && !template.body?.includes('{{payment_link}}')) {
      body += `\n\n[View invoice and pay](${paymentLink})`;
    }

    const htmlBody = ensurePaymentButton(textToHtml(body), paymentLink);

    const finalHtml = buildEmailHtml(htmlBody, companySettings);
    const attachments = attachment ? [{ filename: attachment.filename, content: attachment.content }] : undefined;
    await sendEmail(to, subject, finalHtml, companyName, attachments);
    res.json({ success: true, message: `Invoice email sent to ${to}` });
  } catch (error) {
    console.error('Send invoice error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /send-weekly-update — Weekly service updates, job confirmations, job completions
app.post('/send-weekly-update', rateLimit(10, 60000), authenticateUser, async (req, res) => {
  try {
    const { to, template, data, companySettings, paymentLink } = req.body;
    if (!to || !template) {
      return res.status(400).json({ error: 'Missing required fields: to, template' });
    }

    const companyName = companySettings?.companyName || 'Pool Authority';
    const allData = {
      ...data,
      company_name: companyName,
      owner_name: companySettings?.ownerName || '',
      company_phone: companySettings?.phone || '',
      company_email: companySettings?.email || '',
    };
    const subject = processTemplate(template.subject, allData);
    let body = processTemplate(template.body, allData);

    // If template didn't include {{payment_link}} placeholder, append it as fallback
    if (paymentLink && !template.body?.includes('{{payment_link}}')) {
      body += `\n\n[View invoice and pay](${paymentLink})`;
    }

    let bodyHtml = ensurePaymentButton(textToHtml(body), paymentLink);

    bodyHtml += buildPhotosHtml(data?.photo_urls);
    const htmlBody = buildEmailHtml(bodyHtml, companySettings);
    await sendEmail(to, subject, htmlBody, companyName);
    res.json({ success: true, message: `Email sent to ${to}` });
  } catch (error) {
    console.error('Send weekly update error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// POST /send-quote — Quote emails
app.post('/send-quote', rateLimit(10, 60000), authenticateUser, async (req, res) => {
  try {
    const { to, template, data, companySettings, attachment } = req.body;
    if (!to || !template) {
      return res.status(400).json({ error: 'Missing required fields: to, template' });
    }

    const companyName = companySettings?.companyName || 'Pool Authority';
    const allData = {
      ...data,
      company_name: companyName,
      owner_name: companySettings?.ownerName || '',
      company_phone: companySettings?.phone || '',
      company_email: companySettings?.email || '',
    };
    const subject = processTemplate(template.subject, allData);
    const body = processTemplate(template.body, allData);

    const htmlBody = buildEmailHtml(textToHtml(body), companySettings);
    const attachments = attachment ? [{ filename: attachment.filename, content: attachment.content }] : undefined;
    await sendEmail(to, subject, htmlBody, companyName, attachments);
    res.json({ success: true, message: `Quote email sent to ${to}` });
  } catch (error) {
    console.error('Send quote error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Health check endpoint
app.get('/', (req, res) => {
  const isLive = process.env.STRIPE_SECRET_KEY?.startsWith('sk_live');
  res.json({
    status: 'Pool Authority Payment Server Running',
    version: '1.4.1',
    stripe: process.env.STRIPE_SECRET_KEY ? (isLive ? 'connected (live)' : 'connected (test)') : 'not configured',
    email: RESEND_API_KEY ? 'configured' : 'not configured',
    pool360Import: supabase ? 'enabled' : 'disabled',
    techAssist: (anthropic && openai) ? 'enabled' : 'disabled (set ANTHROPIC_API_KEY + OPENAI_API_KEY)'
  });
});

// Create a Stripe Checkout Session
app.post('/api/create-checkout-session', authenticateUser, async (req, res) => {
  try {
    const {
      customerName,
      customerEmail,
      amount,
      description,
      invoiceNumber,
      customerId,
      companyName,
      successUrl,
      cancelUrl,
      invoiceId,
    } = req.body;

    // Validate required fields
    const parsedAmount = typeof amount === 'number' ? amount : parseFloat(amount);
    // Floor at $0.50 (Stripe's minimum charge) — anything less rounds toward a $0 price or
    // fails at checkout, so the app would think a link was sent when the customer can't pay.
    if (!parsedAmount || parsedAmount < 0.50 || parsedAmount > 999999 || isNaN(parsedAmount)) {
      return res.status(400).json({ error: 'Valid amount is required (between $0.50 and $999,999)' });
    }

    // Use Stripe Payment Links (never expire) instead of Checkout Sessions (24h max)
    const unitAmount = Math.round((parsedAmount + Number.EPSILON) * 100); // Safe cent conversion

    // Build server-hosted success URL
    const serverOrigin = `${req.protocol}://${req.get('host')}`;
    const defaultSuccessUrl = `${serverOrigin}/payment-success?session_id={CHECKOUT_SESSION_ID}`;

    // Create a one-time price for this invoice
    const price = await stripe.prices.create({
      currency: 'usd',
      unit_amount: unitAmount,
      product_data: {
        name: description || 'Pool Authority Service',
        metadata: { invoiceNumber: invoiceNumber || '' },
      },
    });

    // Create a Payment Link (never expires, generates fresh checkout session per click)
    const paymentLink = await stripe.paymentLinks.create({
      line_items: [{ price: price.id, quantity: 1 }],
      after_completion: {
        type: 'redirect',
        redirect: { url: successUrl || defaultSuccessUrl },
      },
      metadata: {
        customerName: customerName || '',
        customerId: customerId || '',
        invoiceNumber: invoiceNumber || '',
        invoiceId: invoiceId || '',
        description: description || '',
        companyName: companyName || '',
        billingMonth: req.body.billingMonth || '',
      },
    });

    // Never return an in-memory-only short URL. Older clients still call this route;
    // a failed insert previously appeared to work until a restart cleared the cache.
    let shortCode = null;
    let shortUrl = `${publicPayBase(req)}/pay/invoice/${paymentLink.id}`;
    if (supabase) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const candidate = generateShortCode();
        const { error: codeErr } = await supabase.from('short_links')
          .insert({ code: candidate, payment_link_id: paymentLink.id, payment_url: paymentLink.url, created_at: new Date().toISOString() });
        if (!codeErr) {
          shortCode = candidate;
          shortUrl = `${publicPayBase(req)}/${candidate}`;
          shortLinks.set(candidate, { paymentUrl: paymentLink.url, paymentLinkId: paymentLink.id, createdAt: new Date().toISOString() });
          break;
        }
        if (codeErr.code !== '23505') { console.error('Short link persist error:', codeErr.message); break; }
      }
    }
    // 2. Also update invoices table if invoice row exists (best effort)
    if (supabase && invoiceNumber) {
      supabase.from('invoices')
        .update({ stripe_payment_link: shortUrl, stripe_invoice_id: paymentLink.id })
        .eq('invoice_number', invoiceNumber)
        .then(() => {})
        .catch(e => console.error('Invoice link update error:', e));
    }

    // Store session info
    paymentSessions.set(paymentLink.id, {
      id: paymentLink.id,
      customerName,
      customerEmail,
      customerId,
      amount,
      invoiceNumber,
      status: 'pending',
      createdAt: new Date().toISOString(),
      paymentUrl: paymentLink.url,
      shortCode
    });

    res.json({
      success: true,
      sessionId: paymentLink.id,
      paymentUrl: shortUrl,
      fullPaymentUrl: paymentLink.url,
      invoiceNumber
    });

  } catch (error) {
    console.error('Error creating checkout session:', error);
    res.status(500).json({ 
      error: 'Failed to create payment session',
      message: error.message 
    });
  }
});

// Create an employee. profiles.id has a FK to auth.users, and recurring_services.assigned_tech
// / service_history.tech_id FK to profiles — so an employee MUST be a real auth user. The
// client can't create auth users; the service role does it here. The account is login-dormant
// (random password) — the crew identifies via the in-app "Who's working?" picker, not a login.
app.post('/api/create-employee', authenticateUser, async (req, res) => {
  try {
    if (!supabase) return res.status(500).json({ error: 'Database not configured' });
    const { name, email, phone, color } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Employee name is required' });

    // Scope to the caller's org (never trust an org id from the body).
    const { data: caller, error: callerErr } = await supabase
      .from('profiles').select('org_id, role').eq('id', req.user.id).single();
    if (callerErr || !caller?.org_id) return res.status(403).json({ error: 'Could not resolve your organization' });

    // Auth needs a unique identifier; use the provided email or a non-deliverable placeholder.
    const providedEmail = (email && String(email).trim()) ? String(email).trim() : '';
    const authEmail = providedEmail || `tech-${crypto.randomBytes(5).toString('hex')}@no-login.poolauthority.local`;

    const { data: created, error: authErr } = await supabase.auth.admin.createUser({
      email: authEmail,
      password: crypto.randomBytes(18).toString('hex'),
      email_confirm: true,
      user_metadata: { full_name: String(name).trim(), role: 'tech' },
    });
    if (authErr) return res.status(400).json({ error: `Auth: ${authErr.message}` });
    const userId = created.user.id;

    const { data: profile, error: profErr } = await supabase.from('profiles').insert({
      id: userId,
      org_id: caller.org_id,
      email: providedEmail,           // keep the UI email clean (blank if none given)
      full_name: String(name).trim(),
      phone: phone || '',
      role: 'tech',
      color: color || '#3B82F6',
      is_active: true,
    }).select().single();
    if (profErr) {
      // Roll back the orphan auth user so a retry doesn't collide.
      await supabase.auth.admin.deleteUser(userId).catch(() => {});
      return res.status(400).json({ error: `Profile: ${profErr.message}` });
    }

    return res.json({
      success: true,
      employee: {
        id: profile.id, name: profile.full_name, email: profile.email,
        phone: profile.phone, color: profile.color, role: profile.role, isActive: profile.is_active,
      },
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

// Create a Payment Link (reusable)
app.post('/api/create-payment-link', authenticateUser, async (req, res) => {
  try {
    const { amount, description, invoiceNumber, customerId, billingMonth, invoiceId, customerName, deactivateLinkId } = req.body;

    if (!amount || typeof amount !== 'number' || !isFinite(amount) || amount <= 0 || amount > 999999.99) {
      return res.status(400).json({ error: 'Valid amount is required (must be between $0.01 and $999,999.99)' });
    }

    // First create a price
    const price = await stripe.prices.create({
      currency: 'usd',
      unit_amount: Math.round((amount + Number.EPSILON) * 100),
      product_data: {
        name: description || 'Pool Authority Service',
      },
    });

    // Then create the payment link. Metadata is copied onto the Checkout Sessions the
    // link spawns, so the app's payment poller can write its ledger keys.
    const paymentLink = await stripe.paymentLinks.create({
      line_items: [
        {
          price: price.id,
          quantity: 1,
        },
      ],
      metadata: {
        invoiceNumber: invoiceNumber || '',
        description: description || '',
        customerId: customerId || '',
        billingMonth: billingMonth || '',
        invoiceId: invoiceId || '',
        customerName: customerName || '',
      },
      after_completion: {
        type: 'redirect',
        redirect: { url: `${req.protocol}://${req.get('host')}/payment-success?session_id={CHECKOUT_SESSION_ID}` },
      },
    });

    // Customer emails receive a short permanent Pool Authority URL instead of Stripe's
    // direct URL: <pay base>/<8-char code>. The code maps to this Stripe link; if the
    // amount is edited later and a replacement link is issued, the code still resolves
    // through the invoice record to the newest active link (resolveInvoiceDestination).
    // PUBLIC_PAY_BASE_URL (e.g. https://pay.poolauthoritycny.com) brands the host;
    // without it the server's own origin is used.
    const payBase = publicPayBase(req);
    let permanentUrl = `${payBase}/pay/invoice/${paymentLink.id}`; // works with no database at all
    if (supabase) {
      // INSERT, never upsert: a (vanishingly rare) code collision must not overwrite
      // another customer's code. Regenerate on conflict; fall back to the plink form
      // if the table is unavailable — the link must never be emailed un-persisted.
      for (let attempt = 0; attempt < 3; attempt++) {
        const shortCode = generateShortCode();
        const { error: codeErr } = await supabase
          .from('short_links')
          .insert({ code: shortCode, payment_link_id: paymentLink.id, payment_url: paymentLink.url, created_at: new Date().toISOString() });
        if (!codeErr) {
          permanentUrl = `${payBase}/${shortCode}`;
          shortLinks.set(shortCode, { paymentUrl: paymentLink.url, paymentLinkId: paymentLink.id, createdAt: new Date().toISOString() });
          break;
        }
        if (codeErr.code !== '23505') { console.error('Short link persist error:', codeErr.message); break; }
      }
    }

    // For existing invoices, make the new destination durable before retiring the old
    // Stripe link. This removes the failure window where an email could be sent with a
    // replacement link but the browser closed before the frontend persisted it.
    if (supabase && invoiceId && /^[0-9a-f-]{36}$/i.test(invoiceId)) {
      const { error: invoiceLinkError } = await supabase
        .from('invoices')
        .update({ stripe_invoice_id: paymentLink.id, stripe_payment_link: permanentUrl })
        .eq('id', invoiceId);
      if (invoiceLinkError) {
        await stripe.paymentLinks.update(paymentLink.id, { active: false }).catch(() => {});
        throw new Error(`Could not save replacement payment link: ${invoiceLinkError.message}`);
      }
    }

    // A changed amount must retire the stale-total Stripe destination. Older customer
    // emails remain usable because their permanent URL resolves to the invoice's new id.
    if (deactivateLinkId && deactivateLinkId !== paymentLink.id && /^plink_[A-Za-z0-9]+$/.test(deactivateLinkId)) {
      try { await stripe.paymentLinks.update(deactivateLinkId, { active: false }); } catch (e) { /* already inactive */ }
    }

    res.json({
      success: true,
      paymentUrl: permanentUrl,
      stripePaymentUrl: paymentLink.url,
      paymentLinkId: paymentLink.id
    });

  } catch (error) {
    console.error('Error creating payment link:', error);
    const safeMessage = process.env.NODE_ENV === 'production' ? 'Failed to create payment link' : error.message;
    res.status(500).json({
      error: 'Failed to create payment link',
      message: safeMessage
    });
  }
});

// Where a customer-facing link should send the customer today. Shared by the short
// code routes and the older /pay/invoice/<plink> form. The URL in an old email never
// changes; it follows the invoice's current stripe_invoice_id after edits, resends,
// and reminders. Returns { kind: 'redirect', url } | { kind: 'paid' } |
// { kind: 'updating' } | { kind: 'notfound' }.
const PAID_PAGE = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Invoice Paid</title></head><body style="font-family:Arial,sans-serif;background:#f1f5f9;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center"><div style="background:white;padding:36px;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,.1);text-align:center;max-width:420px"><h1 style="color:#166534;font-size:24px">Payment already received</h1><p style="color:#475569">Thank you. This invoice has already been paid.</p></div></body></html>`;
const sendDestination = (res, dest) => {
  if (dest.kind === 'redirect') return res.redirect(303, dest.url);
  if (dest.kind === 'paid') return res.status(200).send(PAID_PAGE);
  if (dest.kind === 'unavailable') {
    res.set('Retry-After', '5');
    return res.status(503).send('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Payment page temporarily unavailable</title></head><body style="font-family:Arial,sans-serif;padding:32px;max-width:520px;margin:auto"><h1>Please try again</h1><p>We could not reach the payment service right now. This does not mean your invoice has expired. No payment was submitted by this page.</p><p><a href="" style="display:inline-block;padding:16px;background:#2563eb;color:white">Retry payment page</a></p><p>If this continues, contact Pool Authority and tell us you saw a temporary payment-page error.</p></body></html>');
  }
  if (dest.kind === 'updating') return res.status(409).send('This payment link is being updated. Please contact Pool Authority for assistance.');
  return res.status(404).send('Payment link not found. Please contact Pool Authority for assistance.');
};
async function resolveInvoiceDestination(paymentLinkId) {
  if (!/^plink_[A-Za-z0-9]+$/.test(paymentLinkId)) return { kind: 'notfound' };
  if (!stripe) return { kind: 'unavailable' };
  let anchor;
  try { anchor = await stripe.paymentLinks.retrieve(paymentLinkId); }
  catch (e) { console.error('Payment link retrieve failed:', paymentLinkId, e.code || e.type); return { kind: e.code === 'resource_missing' ? 'notfound' : 'unavailable' }; }
  try {
    // The normal case is an unpaid invoice whose original link is still current.
    // Send the customer straight to Stripe without making the redirect depend on
    // Supabase response time. Paid links and links superseded after an invoice edit
    // are deactivated, so those uncommon cases continue through the database lookup
    // below to show "paid" or locate the replacement destination.
    if (anchor.active && anchor.url) return { kind: 'redirect', url: anchor.url };
    if (!supabase) return { kind: 'unavailable' };
    const meta = anchor.metadata || {};
    let rows = [];

    // First match every invoice that originally shared this link (combined statements).
    const { data: linkedRows, error: linkedError } = await supabase
      .from('invoices')
      .select('id,status,stripe_invoice_id,stripe_payment_link,updated_at')
      .eq('stripe_invoice_id', paymentLinkId)
      .order('updated_at', { ascending: false });
    if (linkedError) throw linkedError;
    rows = linkedRows || [];

    // If this is an older replaced link, its invoice now points at a different plink id.
    if (!rows.length && meta.invoiceId && /^[0-9a-f-]{36}$/i.test(meta.invoiceId)) {
      const { data, error } = await supabase
        .from('invoices')
        .select('id,status,stripe_invoice_id,stripe_payment_link,updated_at')
        .eq('id', meta.invoiceId)
        .limit(1);
      if (error) throw error;
      rows = data || [];
    }
    if (!rows.length && meta.invoiceNumber && meta.customerId) {
      const { data, error } = await supabase
        .from('invoices')
        .select('id,status,stripe_invoice_id,stripe_payment_link,updated_at')
        .eq('customer_id', meta.customerId)
        .eq('invoice_number', meta.invoiceNumber)
        .order('updated_at', { ascending: false })
        .limit(1);
      if (error) throw error;
      rows = data || [];
    }

    if (rows.length && rows.every(row => row.status === 'paid' || row.status === 'void')) return { kind: 'paid' };

    const currentId = rows.find(row => /^plink_[A-Za-z0-9]+$/.test(row.stripe_invoice_id || ''))?.stripe_invoice_id || paymentLinkId;
    const current = currentId === paymentLinkId ? anchor : await stripe.paymentLinks.retrieve(currentId);
    if (!current.active || !current.url) return { kind: 'updating' };
    return { kind: 'redirect', url: current.url };
  } catch (error) {
    console.error('Permanent invoice link lookup failed:', error.message);
    return { kind: 'unavailable' };
  }
}

// Older emails carry /pay/invoice/<plink>; they keep working forever.
app.get('/pay/invoice/:paymentLinkId', async (req, res) => {
  const { paymentLinkId } = req.params;
  if (!/^plink_[A-Za-z0-9]+$/.test(paymentLinkId)) return res.status(404).send('Payment link not found.');
  return sendDestination(res, await resolveInvoiceDestination(paymentLinkId));
});

// Settle whatever has been PAID on a payment link or checkout session, using the same
// tested logic as the webhook (lib/settlePayment.js — idempotent, keyed on the
// payment). The app's poller calls this instead of allocating money itself, so there
// is exactly one implementation of "what does a payment do to the books", and a
// stale device can never apply a payment against an old copy of an invoice.
app.post('/api/settle-payment', authenticateUser, async (req, res) => {
  try {
    const { sessionId } = req.body || {};
    if (!sessionId || typeof sessionId !== 'string' || !/^(plink_|cs_)[A-Za-z0-9_]+$/.test(sessionId)) {
      return res.status(400).json({ error: 'sessionId (plink_… or cs_…) is required' });
    }
    if (!supabase) return res.status(503).json({ error: 'Database not configured' });
    if (!stripe) return res.status(503).json({ error: 'Stripe not configured' });
    let sessions = [];
    if (sessionId.startsWith('plink_')) {
      const allSessions = await listPaymentLinkCheckoutSessions(sessionId);
      sessions = allSessions.filter(s => s.payment_status === 'paid'); // every paid checkout, oldest last
    } else {
      const s = await stripe.checkout.sessions.retrieve(sessionId);
      if (s && s.payment_status === 'paid') sessions = [s];
    }
    const results = [];
    for (const session of sessions.slice().reverse()) {
      const r = await settleCheckoutSession({ supabase, session });
      const d = r.detail || {};
      results.push({
        sessionId: session.id,
        paymentIntent: typeof session.payment_intent === 'string' ? session.payment_intent : (session.payment_intent?.id || null),
        amountTotal: session.amount_total / 100,
        mode: r.mode, handled: r.handled, failed: r.failed, duplicate: r.duplicate,
        settled: r.mode === 'statement' ? d.settled : (d.settled ? 1 : 0),
        partial: r.mode === 'statement' ? d.partial : (d.partial ? 1 : 0),
        flagged: Boolean(d.flagged),
        shortfall: d.shortfall || 0,
        overpayment: d.overpayment || 0,
        invoiceIds: d.invoiceIds || [],
      });
    }
    res.json({ success: true, paidSessions: sessions.length, results });
  } catch (error) {
    console.error('Error settling payment:', error);
    res.status(500).json({ error: 'Failed to settle payment', message: error.message });
  }
});

// Check payment status (supports both Checkout Session IDs and Payment Link IDs)
app.get('/api/payment-status/:sessionId', optionalAuth, async (req, res) => {
  try {
    const { sessionId } = req.params;

    // Payment Link IDs start with "plink_" — look up completed checkout sessions for this link.
    // Check ALL recent sessions for a PAID one: every open of the link creates a fresh
    // unpaid session, so limit:1 (newest) hid the paid session behind any later click —
    // which is exactly how combined-statement payments went undetected.
    if (sessionId.startsWith('plink_')) {
      const sessions = await listPaymentLinkCheckoutSessions(sessionId, { stopAfterPaid: true });
      const paid = sessions.find(s => s.payment_status === 'paid');
      const session = paid || sessions[0];
      if (session) {
        return res.json({
          success: true,
          status: session.payment_status,
          amountTotal: session.amount_total / 100,
          customerEmail: session.customer_details?.email || session.customer_email,
          metadata: session.metadata,
          // Identity of the PAYMENT (a link can be paid more than once) — the app keys
          // its idempotency on this, matching lib/paymentAllocation.js paymentIdOf().
          sessionId: session.id,
          paymentIntent: typeof session.payment_intent === 'string' ? session.payment_intent : (session.payment_intent?.id || null),
        });
      }
      // No sessions yet — payment link exists but hasn't been used
      return res.json({ success: true, status: 'unpaid' });
    }

    // Regular Checkout Session ID
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    res.json({
      success: true,
      status: session.payment_status,
      amountTotal: session.amount_total / 100,
      customerEmail: session.customer_details?.email || session.customer_email,
      metadata: session.metadata,
      sessionId: session.id,
      paymentIntent: typeof session.payment_intent === 'string' ? session.payment_intent : (session.payment_intent?.id || null),
    });

  } catch (error) {
    console.error('Error checking payment status:', error);
    res.status(500).json({
      error: 'Failed to check payment status',
      message: error.message
    });
  }
});

// Resolve a buy.stripe.com URL back to its Payment Link id and paid status.
// Some invoices store only the link URL: pre-v5.10.10 builds stamped a re-minted
// (statement/resend) link's URL into stripe_payment_link but the id column kept
// the old per-invoice id, so status can only be checked starting from the URL.
app.get('/api/payment-link-by-url', optionalAuth, async (req, res) => {
  try {
    const { url } = req.query;
    if (!url || !/^https:\/\/buy\.stripe\.com\/[A-Za-z0-9_]+$/.test(url)) {
      return res.status(400).json({ error: 'Invalid payment link URL' });
    }
    // Stripe has no lookup-by-URL — page through recent links (newest first),
    // capped so a miss can't turn into an unbounded scan of the whole account.
    let match = null;
    let scanned = 0;
    for await (const link of stripe.paymentLinks.list({ limit: 100 })) {
      if (link.url === url) { match = link; break; }
      if (++scanned >= 500) break;
    }
    if (!match) return res.json({ success: true, found: false });
    const sessions = await listPaymentLinkCheckoutSessions(match.id, { stopAfterPaid: true });
    const paid = sessions.find(s => s.payment_status === 'paid');
    const session = paid || sessions[0];
    return res.json({
      success: true,
      found: true,
      paymentLinkId: match.id,
      active: match.active,
      status: session ? session.payment_status : 'unpaid',
      amountTotal: session ? session.amount_total / 100 : null,
      customerEmail: session ? (session.customer_details?.email || session.customer_email) : null,
      metadata: session ? session.metadata : null,
      paidAt: paid ? paid.created : null
    });
  } catch (error) {
    console.error('Error resolving payment link by URL:', error);
    res.status(500).json({ error: 'Failed to resolve payment link', message: error.message });
  }
});

// Webhook handler (route registered above express.json() middleware for raw body access)
async function handleStripeWebhook(req, res) {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  let event;

  try {
    if (webhookSecret) {
      event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } else {
      // No secret configured → refuse. NEVER parse an unverified body: a forged
      // checkout.session.completed could mark any invoice paid and deactivate links.
      console.error('STRIPE_WEBHOOK_SECRET not set — rejecting unverified webhook');
      return res.status(500).json({ error: 'Webhook secret not configured' });
    }
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Stripe treats any 2xx as "delivered". If a database write fails part-way we answer
  // 5xx instead so the event is redelivered and the remaining work finishes; every
  // write below is idempotent so a redelivery never applies money twice.
  let dbFailed = false;
  // Pure duplicate delivery (everything was already settled) — no second receipt.
  let alreadySettled = false;

  // Handle the event
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const session = event.data.object;
      // Delayed methods (bank debits etc.) fire session.completed before the money
      // moves — settle only once Stripe reports the payment as paid.
      if (session.payment_status && session.payment_status !== 'paid') {
        console.log(`Checkout ${session.id} completed with payment_status=${session.payment_status} — waiting for async_payment_succeeded`);
        break;
      }
      console.log('Payment successful!', {
        sessionId: session.id,
        amount: session.amount_total / 100,
        customer: session.customer_email,
        metadata: session.metadata
      });

      // Update payment session status (in-memory cache)
      const cacheKey = session.payment_link || session.id;
      if (paymentSessions.has(cacheKey)) {
        const paymentSession = paymentSessions.get(cacheKey);
        paymentSession.status = 'paid';
        paymentSession.paidAt = new Date().toISOString();
        paymentSessions.set(cacheKey, paymentSession);
      }

      // Deactivate the Payment Link so customer can't pay twice
      if (session.payment_link) {
        stripe.paymentLinks.update(session.payment_link, { active: false })
          .then(() => console.log(`Deactivated payment link ${session.payment_link}`))
          .catch(e => console.error('Failed to deactivate payment link:', e.message));
      }

      // Record the payment: single invoice (by number) or combined statement (by link).
      // All money rules + idempotency live in lib/settlePayment.js and are covered by
      // the test suite (npm test). A failed write here must NOT be acknowledged to Stripe.
      let settledInfo = null;
      if (supabase) {
        try {
          const settled = await settleCheckoutSession({ supabase, session });
          settledInfo = settled;
          if (settled.failed) dbFailed = true;
          // A receipt is owed once per PAYMENT, independent of which delivery (or the
          // app's settle endpoint) recorded it: skip only when one was already sent.
          if (settled.receiptRecorded) alreadySettled = true;
        } catch (dbErr) {
          console.error('Failed to record payment in Supabase:', dbErr.message);
          dbFailed = true;
        }
      } else {
        // No database client (env not configured): keep the event retryable rather
        // than acknowledging a payment nothing recorded.
        console.error('Supabase not configured — payment not recorded; asking Stripe to redeliver');
        dbFailed = true;
      }

      // Send payment receipt email. For payment-link checkouts the address the customer
      // typed lives in customer_details.email; customer_email is only a prefill (null here),
      // so receipts silently never sent before. Skipped when the database work failed
      // (the redelivery sends it once the books are right) and when this payment's
      // receipt was already sent (payments[pid].receipt on the invoice).
      const receiptEmail = session.customer_details?.email || session.customer_email;
      if (receiptEmail && !dbFailed && !alreadySettled) {
        try {
          const amount = (session.amount_total / 100).toFixed(2);
          const customerName = session.metadata?.customerName || 'Valued Customer';
          const companyName = session.metadata?.companyName || 'Pool Authority';
          const invoiceRef = session.metadata?.invoiceNumber || session.metadata?.description || '';
          const receiptHtml = buildEmailHtml(`
            <h2 style="color:#1e3a5f;margin-top:0;">Payment Received — Thank You!</h2>
            <p>Hi ${escapeHtml(customerName)},</p>
            <p>We've received your payment. Here are the details:</p>
            <table style="width:100%;border-collapse:collapse;margin:20px 0;">
              <tr style="border-bottom:1px solid #eee;">
                <td style="padding:10px 0;color:#666;">Amount Paid</td>
                <td style="padding:10px 0;text-align:right;font-weight:bold;font-size:18px;color:#1e3a5f;">$${amount}</td>
              </tr>
              <tr style="border-bottom:1px solid #eee;">
                <td style="padding:10px 0;color:#666;">Date</td>
                <td style="padding:10px 0;text-align:right;">${new Date().toLocaleDateString()}</td>
              </tr>
              ${invoiceRef ? `<tr style="border-bottom:1px solid #eee;">
                <td style="padding:10px 0;color:#666;">Reference</td>
                <td style="padding:10px 0;text-align:right;">${escapeHtml(invoiceRef)}</td>
              </tr>` : ''}
              <tr>
                <td style="padding:10px 0;color:#666;">Transaction ID</td>
                <td style="padding:10px 0;text-align:right;font-size:12px;color:#888;">${session.id}</td>
              </tr>
            </table>
            <p>If you have any questions about this payment, please don't hesitate to reach out.</p>
            <p>Thank you for your business!</p>
          `, { companyName });

          await sendEmail(
            receiptEmail,
            `Payment Receipt — $${amount} — ${companyName}`,
            receiptHtml,
            companyName
          );
          console.log(`Payment receipt email sent to ${receiptEmail}`);
          // Remember the receipt on the payment (before answering Stripe) so a
          // redelivery doesn't send another.
          if (supabase && settledInfo && settledInfo.invoiceIds && settledInfo.invoiceIds.length) {
            try { await markReceiptSent({ supabase, invoiceId: settledInfo.invoiceIds[0], session }); }
            catch (e) { console.warn('Receipt marker failed:', e.message); }
          }
        } catch (emailErr) {
          console.error('Failed to send payment receipt email:', emailErr.message);
          // Don't fail the webhook response for email errors
        }
      }
      break;
    }

    case 'payment_intent.payment_failed': {
      const failedPayment = event.data.object;
      console.log('Payment failed:', failedPayment.id);
      // Update invoice status if we can identify it
      if (supabase && failedPayment.metadata?.invoiceNumber) {
        await supabase
          .from('invoices')
          .update({ status: 'payment_failed' })
          .eq('invoice_number', failedPayment.metadata.invoiceNumber)
          .eq('status', 'pending');
      }
      break;
    }

    default:
      console.log(`Unhandled event type: ${event.type}`);
  }

  if (dbFailed) {
    // Not acknowledged: Stripe retries (with backoff, for up to 3 days) until the
    // database work completes.
    console.error(`Webhook ${event.id} (${event.type}): database update incomplete — asking Stripe to redeliver`);
    return res.status(500).json({ received: false, retry: true });
  }
  res.json({ received: true });
}

// Short payment link redirect
// ============================================================
// VAN TRACKING — live "on my way" customer portal
// Position docs live in a private storage bucket, touched only by this
// server (service role) — no table migration, no RLS to configure.
// The 24-hex token in the link is the only secret; links expire in 12h.
// ============================================================
const TRACK_BUCKET = 'van-tracking';
const TRACK_TOKEN_RE = /^[a-f0-9]{24}$/;
let trackBucketReady = false;

async function ensureTrackBucket() {
  if (trackBucketReady || !supabase) return;
  try { await supabase.storage.createBucket(TRACK_BUCKET, { public: false }); } catch (e) { /* already exists */ }
  trackBucketReady = true;
}

async function readTrack(token) {
  await ensureTrackBucket();
  const { data, error } = await supabase.storage.from(TRACK_BUCKET).download(`${token}.json`);
  if (error || !data) return null;
  try { return JSON.parse(await data.text()); } catch { return null; }
}

async function writeTrack(token, doc) {
  await ensureTrackBucket();
  await supabase.storage.from(TRACK_BUCKET).upload(`${token}.json`, Buffer.from(JSON.stringify(doc)), { upsert: true, contentType: 'application/json' });
}

// Start a tracking session (tech app, authed). Returns the shareable link.
app.post('/api/track/start', rateLimit(30, 60000), authenticateUser, async (req, res) => {
  try {
    if (!supabase) return res.status(500).json({ error: 'Storage unavailable' });
    const { destLat, destLng, firstName, techName, company, etaMin } = req.body || {};
    if (typeof destLat !== 'number' || typeof destLng !== 'number') {
      return res.status(400).json({ error: 'destLat/destLng required' });
    }
    const token = require('crypto').randomBytes(12).toString('hex');
    const now = new Date().toISOString();
    await writeTrack(token, {
      dest: { lat: destLat, lng: destLng },
      firstName: String(firstName || '').slice(0, 40),
      techName: String(techName || '').slice(0, 60),
      company: String(company || 'Pool Authority').slice(0, 80),
      status: 'enroute',
      etaMin: typeof etaMin === 'number' ? etaMin : null,
      van: null,
      createdAt: now,
      updatedAt: now,
    });
    // Lazy cleanup of stale docs (>2 days), best effort
    supabase.storage.from(TRACK_BUCKET).list('', { limit: 100 }).then(({ data }) => {
      const cutoff = Date.now() - 2 * 24 * 3600 * 1000;
      const old = (data || []).filter(f => f.created_at && new Date(f.created_at).getTime() < cutoff).map(f => f.name);
      if (old.length) supabase.storage.from(TRACK_BUCKET).remove(old).catch(() => {});
    }).catch(() => {});
    res.json({ token, url: `${req.protocol}://${req.get('host')}/track/${token}` });
  } catch (e) {
    console.error('track/start:', e.message);
    res.status(500).json({ error: 'Could not start tracking' });
  }
});

// Position update from the tech's phone (authed; every ~15s while en route)
app.post('/api/track/update', rateLimit(120, 60000), authenticateUser, async (req, res) => {
  try {
    const { token, lat, lng, etaMin, status } = req.body || {};
    if (!TRACK_TOKEN_RE.test(String(token || ''))) return res.status(400).json({ error: 'Bad token' });
    const doc = await readTrack(token);
    if (!doc) return res.status(404).json({ error: 'Unknown token' });
    if (typeof lat === 'number' && typeof lng === 'number') doc.van = { lat, lng };
    if (typeof etaMin === 'number') doc.etaMin = etaMin;
    if (status && ['enroute', 'arrived', 'ended'].includes(status)) doc.status = status;
    doc.updatedAt = new Date().toISOString();
    await writeTrack(token, doc);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Update failed' });
  }
});

// Public JSON the portal polls (token in the URL is the auth)
app.get('/api/track/:token', rateLimit(240, 60000), async (req, res) => {
  const { token } = req.params;
  if (!TRACK_TOKEN_RE.test(token)) return res.status(404).json({ error: 'Not found' });
  const doc = await readTrack(token).catch(() => null);
  if (!doc) return res.status(404).json({ error: 'Not found' });
  if (Date.now() - new Date(doc.createdAt).getTime() > 12 * 3600 * 1000) {
    return res.json({ status: 'ended', expired: true });
  }
  res.json(doc);
});

// Public tracking page — Google Map when a key is configured, clean text tracker otherwise
app.get('/track/:token', (req, res) => {
  const { token } = req.params;
  if (!TRACK_TOKEN_RE.test(token)) return res.status(404).send('Invalid tracking link.');
  const mapsKey = process.env.GOOGLE_MAPS_KEY || '';
  res.setHeader('Content-Type', 'text/html');
  res.send(`<!DOCTYPE html>
<html><head>
<meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Technician on the way</title>
<style>
  * { box-sizing: border-box; margin: 0; }
  body { font-family: -apple-system, 'Segoe UI', Arial, sans-serif; background: #f1f5f9; color: #1e293b; }
  .head { background: linear-gradient(135deg, #1e3a5f, #2d5a87); color: #fff; padding: 18px 20px; }
  .head h1 { font-size: 18px; }
  .head .co { font-size: 12px; opacity: .8; margin-top: 2px; }
  .card { background: #fff; margin: 14px; border-radius: 14px; padding: 18px; box-shadow: 0 2px 10px rgba(0,0,0,.06); }
  .eta { font-size: 44px; font-weight: 800; color: #059669; line-height: 1; }
  .eta small { font-size: 15px; font-weight: 600; color: #64748b; }
  .sub { color: #64748b; font-size: 13px; margin-top: 6px; }
  #map { height: 46vh; margin: 0 14px 14px; border-radius: 14px; background: #e2e8f0; display: none; }
  .foot { text-align: center; color: #94a3b8; font-size: 11px; padding: 10px 0 20px; }
  .arrived { color: #2563eb; font-size: 30px; font-weight: 800; }
  .pulse { display: inline-block; width: 10px; height: 10px; border-radius: 50%; background: #10b981; margin-right: 6px; animation: p 1.4s infinite; }
  @keyframes p { 0%,100% { opacity: 1 } 50% { opacity: .3 } }
</style>
</head><body>
<div class="head"><h1 id="title">🚐 Your technician is on the way</h1><div class="co" id="co"></div></div>
<div class="card">
  <div id="status"><span class="pulse"></span><span id="statustext">Connecting…</span></div>
  <div style="margin-top:10px;"><span class="eta" id="eta">–</span> <small id="etaunit"></small></div>
  <div class="sub" id="dist"></div>
</div>
<div id="map"></div>
<div class="foot" id="foot"></div>
<script>
var TOKEN='${token}', MAPS_KEY='${mapsKey}';
var map=null, vanMarker=null, destMarker=null, fitted=false;
function hav(a,b,c,d){var R=3958.8,p=Math.PI/180,x=(c-a)*p/2,y=(d-b)*p/2,h=Math.sin(x)*Math.sin(x)+Math.cos(a*p)*Math.cos(c*p)*Math.sin(y)*Math.sin(y);return 2*R*Math.asin(Math.sqrt(h));}
function initMapIfReady(doc){
  if(!MAPS_KEY||map||!window.google||!google.maps||!doc.dest)return;
  document.getElementById('map').style.display='block';
  map=new google.maps.Map(document.getElementById('map'),{center:{lat:doc.dest.lat,lng:doc.dest.lng},zoom:12,disableDefaultUI:true,zoomControl:true});
  destMarker=new google.maps.Marker({position:{lat:doc.dest.lat,lng:doc.dest.lng},map:map,label:'🏠'});
}
function render(doc){
  var st=document.getElementById('statustext'),eta=document.getElementById('eta'),unit=document.getElementById('etaunit'),dist=document.getElementById('dist');
  document.getElementById('co').textContent=doc.company||'';
  document.getElementById('foot').textContent='Live tracking by '+(doc.company||'Pool Authority');
  if(doc.expired||doc.status==='ended'){st.textContent='This tracking link has ended.';eta.textContent='–';unit.textContent='';dist.textContent='';return;}
  if(doc.status==='arrived'){document.getElementById('title').textContent='🎉 We\\u2019ve arrived!';st.textContent='Your technician '+(doc.techName||'')+' is here.';eta.innerHTML='<span class=\"arrived\">Here now</span>';unit.textContent='';dist.textContent='';}
  else{
    st.textContent=(doc.techName?doc.techName+' is':'We are')+' heading your way'+(doc.firstName?', '+doc.firstName:'')+'.';
    if(doc.etaMin!=null){eta.textContent='~'+doc.etaMin;unit.textContent='minutes away';}
    else{eta.textContent='On the way';unit.textContent='';}
    if(doc.van&&doc.dest){var m=hav(doc.van.lat,doc.van.lng,doc.dest.lat,doc.dest.lng);dist.textContent=m<0.25?'Almost there!':m.toFixed(1)+' miles away';}
  }
  initMapIfReady(doc);
  if(map&&doc.van){
    var vp={lat:doc.van.lat,lng:doc.van.lng};
    if(!vanMarker)vanMarker=new google.maps.Marker({position:vp,map:map,label:'🚐'});
    else vanMarker.setPosition(vp);
    if(!fitted&&doc.dest){var b=new google.maps.LatLngBounds();b.extend(vp);b.extend({lat:doc.dest.lat,lng:doc.dest.lng});map.fitBounds(b,60);fitted=true;}
  }
}
function poll(){
  fetch('/api/track/'+TOKEN).then(function(r){if(!r.ok)throw 0;return r.json();}).then(render)
  .catch(function(){document.getElementById('statustext').textContent='Tracking unavailable.';});
}
window.gm_authFailure=function(){document.getElementById('map').style.display='none';};
if(MAPS_KEY){var s=document.createElement('script');s.src='https://maps.googleapis.com/maps/api/js?key='+MAPS_KEY;s.async=true;s.onload=poll;s.onerror=poll;document.head.appendChild(s);}
poll();setInterval(poll,12000);
</script>
</body></html>`);
});

// Short customer-facing links: <pay base>/<code> (new) and /pay/<code> (older emails).
// The code maps to the Stripe link it was minted for and, through the invoice record,
// to whatever link is current now — so an old email never dead-ends after an edit.
const handleShortCode = async (req, res) => {
  const { code } = req.params;

  // Codes are exactly 8 alphanumerics (generateShortCode). Reject anything else BEFORE any
  // lookup — otherwise a code like "%" turns the LIKE query into "%/pay/%" and redirects to
  // some other customer's live payment link.
  if (!/^[A-Za-z0-9]{8}$/.test(code)) {
    return res.status(404).send('Invalid or expired payment link.');
  }

  // Primary: the short_links table (persisted at creation) → current destination.
  // The in-memory cache only supplies the link id; the destination is always resolved
  // live so a replaced or paid link is never served from a stale cached URL.
  const cached = shortLinks.get(code);
  let linkId = cached?.paymentLinkId || null;
  let lookupFailed = !supabase;
  if (!linkId && supabase) {
    try {
      const { data: linkData, error: linkError } = await supabase
        .from('short_links')
        .select('payment_link_id, payment_url')
        .eq('code', code)
        .limit(1)
        .maybeSingle();
      if (linkError) lookupFailed = true;
      if (linkData?.payment_link_id) linkId = linkData.payment_link_id;
    } catch (e) {
      lookupFailed = true;
      // Table may not exist yet or no match — fall through to invoices lookup
    }
  }
  if (linkId) {
    const dest = await resolveInvoiceDestination(linkId);
    if (dest.kind !== 'notfound') {
      if (dest.kind === 'redirect') shortLinks.set(code, { paymentUrl: dest.url, paymentLinkId: linkId, createdAt: new Date().toISOString() });
      return sendDestination(res, dest);
    }
  }

  // Fallback: look up in invoices table by the URL stored on the invoice (legacy rows)
  if (supabase) {
    try {
      const shortUrl = `%/${code}`;
      const { data, error } = await supabase
        .from('invoices')
        .select('stripe_payment_link, stripe_invoice_id')
        .like('stripe_payment_link', shortUrl)
        .limit(1)
        .maybeSingle();
      if (error) lookupFailed = true;

      if (data?.stripe_invoice_id) {
        if (data.stripe_invoice_id.startsWith('plink_')) {
          return sendDestination(res, await resolveInvoiceDestination(data.stripe_invoice_id));
        }
        try {
          const paymentLink = await stripe.paymentLinks.retrieve(data.stripe_invoice_id);
          if (paymentLink?.url && paymentLink.active) {
            shortLinks.set(code, { paymentUrl: paymentLink.url, paymentLinkId: paymentLink.id, createdAt: new Date().toISOString() });
            return res.redirect(303, paymentLink.url);
          }
        } catch (plErr) {
          try {
            const session = await stripe.checkout.sessions.retrieve(data.stripe_invoice_id);
            if (session?.url) {
              shortLinks.set(code, { paymentUrl: session.url, sessionId: session.id, createdAt: new Date().toISOString() });
              return res.redirect(303, session.url);
            }
          } catch (csErr) {
            console.error('Short link lookup - neither payment link nor session:', csErr.message);
          }
        }
      }
    } catch (e) {
      lookupFailed = true;
      console.error('Short link lookup error:', e.message);
    }
  }

  if (lookupFailed) return sendDestination(res, { kind: 'unavailable' });
  res.status(404).send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Link Not Found</title>
<style>body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#f1f5f9;margin:0}
.card{background:#fff;padding:40px;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,.1);text-align:center;max-width:400px}
h1{color:#1e3a5f;font-size:20px}p{color:#64748b;font-size:14px}</style></head>
<body><div class="card"><h1>Payment Link Not Found</h1><p>This payment link is no longer active. Please contact your pool service provider for a new link.</p></div></body></html>`);
};
app.get('/pay/:code', handleShortCode);
// Root form, e.g. https://pay.poolauthoritycny.com/Ab3kR9xZ — the pattern keeps every
// other route (/api/…, /payment-success, /pay/…) out of this handler.
app.get('/:code([A-Za-z0-9]{8})', handleShortCode);

// Payment success page — customers are redirected here after paying via Stripe
app.get('/payment-success', async (req, res) => {
  const sessionId = req.query.session_id;
  let amount = '';
  let customerName = 'Valued Customer';
  let invoiceRef = '';

  if (sessionId && stripe) {
    try {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      amount = (session.amount_total / 100).toFixed(2);
      customerName = session.metadata?.customerName || customerName;
      invoiceRef = session.metadata?.invoiceNumber || '';
    } catch (e) {
      console.error('Error retrieving session for success page:', e.message);
    }
  }

  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Payment Successful - Pool Authority</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:linear-gradient(135deg,#1e3a5f 0%,#2563eb 100%);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
  .card{background:#fff;border-radius:16px;box-shadow:0 20px 60px rgba(0,0,0,.2);max-width:480px;width:100%;padding:48px 36px;text-align:center}
  .check{width:80px;height:80px;background:#22c55e;border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 24px}
  .check svg{width:40px;height:40px;color:#fff}
  h1{color:#1e3a5f;font-size:24px;margin-bottom:8px}
  .subtitle{color:#64748b;font-size:16px;margin-bottom:24px}
  .details{background:#f8fafc;border-radius:12px;padding:20px;margin-bottom:24px;text-align:left}
  .row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #e2e8f0}
  .row:last-child{border:none}
  .label{color:#64748b;font-size:14px}
  .value{color:#1e3a5f;font-weight:600;font-size:14px}
  .amount{font-size:18px}
  .note{color:#94a3b8;font-size:13px;margin-top:16px}
</style></head><body>
<div class="card">
  <div class="check"><svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M5 13l4 4L19 7"/></svg></div>
  <h1>Payment Successful!</h1>
  <p class="subtitle">Thank you${customerName !== 'Valued Customer' ? ', ' + escapeHtml(customerName.split(' ')[0]) : ''}! Your payment has been received.</p>
  ${amount ? `<div class="details">
    <div class="row"><span class="label">Amount Paid</span><span class="value amount">$${amount}</span></div>
    ${invoiceRef ? `<div class="row"><span class="label">Reference</span><span class="value">${escapeHtml(invoiceRef)}</span></div>` : ''}
    <div class="row"><span class="label">Date</span><span class="value">${new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}</span></div>
  </div>` : ''}
  <p class="note">A receipt has been sent to your email. You may close this page.</p>
</div>
</body></html>`);
});

// Payment cancelled page
app.get('/payment-cancelled', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Payment Cancelled - Pool Authority</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:linear-gradient(135deg,#1e3a5f 0%,#2563eb 100%);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
  .card{background:#fff;border-radius:16px;box-shadow:0 20px 60px rgba(0,0,0,.2);max-width:480px;width:100%;padding:48px 36px;text-align:center}
  .icon{width:80px;height:80px;background:#f59e0b;border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 24px}
  .icon svg{width:40px;height:40px;color:#fff}
  h1{color:#1e3a5f;font-size:24px;margin-bottom:8px}
  .subtitle{color:#64748b;font-size:16px;margin-bottom:16px}
  .note{color:#94a3b8;font-size:13px}
</style></head><body>
<div class="card">
  <div class="icon"><svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M6 18L18 6M6 6l12 12"/></svg></div>
  <h1>Payment Cancelled</h1>
  <p class="subtitle">No charge was made. If you'd like to try again, please use the payment link from your invoice email.</p>
  <p class="note">You may close this page.</p>
</div>
</body></html>`);
});

// Get all payment sessions (for admin)
app.get('/api/payments', authenticateUser, (req, res) => {
  const payments = Array.from(paymentSessions.values());
  res.json({
    success: true,
    payments: payments.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
  });
});

// ============================================================
// Signed Contract PDF Email
// ============================================================

const signedContractUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    cb(null, file.mimetype === 'application/pdf');
  },
});

app.post('/api/send-signed-contract', rateLimit(10, 60000), authenticateUser, signedContractUpload.single('pdf'), async (req, res) => {
  try {
    const { customerEmail, companyEmail, contractNumber, customerName, companyName } = req.body;
    if (!req.file) {
      return res.status(400).json({ error: 'Missing PDF file' });
    }
    if (!customerEmail && !companyEmail) {
      return res.status(400).json({ error: 'At least one email address required' });
    }

    const pdfBase64 = req.file.buffer.toString('base64');
    const attachment = [{
      filename: `contract-${contractNumber || 'signed'}.pdf`,
      content: pdfBase64,
    }];

    const fromName = companyName || 'Pool Authority';
    const results = [];

    // Send to customer
    if (customerEmail) {
      try {
        await sendEmail(
          customerEmail,
          `Your Signed Contract #${contractNumber}`,
          `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto;">
            <div style="background: linear-gradient(135deg, #1B3A5C 0%, #2d5a8e 100%); padding: 32px; text-align: center;">
              <h1 style="color: white; margin: 0; font-size: 24px;">${escapeHtml(fromName)}</h1>
            </div>
            <div style="padding: 32px; background: white;">
              <p style="color: #374151; font-size: 16px; line-height: 1.6;">Hi ${escapeHtml(customerName || 'there')},</p>
              <p style="color: #374151; font-size: 16px; line-height: 1.6;">Thank you for signing your agreement. A copy of your signed contract (#${escapeHtml(contractNumber || '')}) is attached to this email for your records.</p>
              <p style="color: #6b7280; font-size: 14px;">If you have any questions, please don't hesitate to reach out.</p>
            </div>
          </div>`,
          fromName,
          attachment
        );
        results.push({ to: customerEmail, status: 'sent' });
      } catch (e) {
        results.push({ to: customerEmail, status: 'failed', error: e.message });
      }
    }

    // Send to company
    if (companyEmail) {
      try {
        await sendEmail(
          companyEmail,
          `Contract #${contractNumber} Signed by ${customerName || 'Customer'}`,
          `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto;">
            <div style="background: linear-gradient(135deg, #1B3A5C 0%, #2d5a8e 100%); padding: 32px; text-align: center;">
              <h1 style="color: white; margin: 0; font-size: 24px;">${escapeHtml(fromName)}</h1>
            </div>
            <div style="padding: 32px; background: white;">
              <p style="color: #374151; font-size: 16px; line-height: 1.6;">Contract #${escapeHtml(contractNumber || '')} has been signed by <strong>${escapeHtml(customerName || 'the customer')}</strong>.</p>
              <p style="color: #374151; font-size: 16px; line-height: 1.6;">The signed PDF is attached to this email.</p>
            </div>
          </div>`,
          fromName,
          attachment
        );
        results.push({ to: companyEmail, status: 'sent' });
      } catch (e) {
        results.push({ to: companyEmail, status: 'failed', error: e.message });
      }
    }

    res.json({ success: true, results });
  } catch (error) {
    console.error('Send signed contract error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// Global error handler — catch unhandled Express errors
app.use((err, req, res, next) => {
  console.error('Unhandled Express error:', err);
  const safeMessage = process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message;
  res.status(500).json({ error: safeMessage });
});

// Catch unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  process.exit(1);
});

// Start server
const PORT = process.env.PORT || 3001;
// ============================================================
// Resend delivery webhook — bounces and spam complaints flag the customer's email
// ============================================================
// Resend signs webhooks with Svix: HMAC-SHA256 over "<svix-id>.<svix-timestamp>.<raw body>"
// using the base64 secret after "whsec_", sent as "v1,<base64 sig>" (space-separated list).
const verifySvixSignature = (req) => {
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret) return { ok: false, reason: 'RESEND_WEBHOOK_SECRET not set' };
  const id = req.headers['svix-id'];
  const ts = req.headers['svix-timestamp'];
  const sigHeader = req.headers['svix-signature'];
  if (!id || !ts || !sigHeader) return { ok: false, reason: 'missing svix headers' };
  if (!/^\d+$/.test(String(ts)) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return { ok: false, reason: 'timestamp outside tolerance' };
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
  const key = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
  const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.${raw}`).digest('base64');
  const ok = String(sigHeader).split(' ').some(part => {
    const [version, sig] = part.split(',');
    if (version !== 'v1' || !sig) return false;
    const a = Buffer.from(sig), b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
  return ok ? { ok: true } : { ok: false, reason: 'signature mismatch' };
};

const RESEND_EVENT_STATE = {
  'email.bounced': 'bounced',
  'email.failed': 'bounced',          // Resend could not send at all (e.g. invalid address)
  'email.complained': 'complained',
  'email.delivery_delayed': 'delayed',
  'email.delivered': 'delivered',
};
// ilike treats % and _ as wildcards — an address is a literal, not a pattern.
const ilikeLiteral = (s) => String(s).replace(/[\\%_]/g, '\\$&');

async function handleResendWebhook(req, res) {
  const check = verifySvixSignature(req);
  if (!check.ok) {
    console.error('Resend webhook rejected:', check.reason);
    return res.status(400).json({ error: check.reason });
  }
  let event;
  try { event = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : req.body); }
  catch { return res.status(400).json({ error: 'Invalid JSON' }); }

  const type = event.type || '';
  const state = RESEND_EVENT_STATE[type];
  const d = event.data || {};
  const recipients = (Array.isArray(d.to) ? d.to : [d.to]).filter(Boolean).map(e => String(e).trim().toLowerCase());
  if (!state || !supabase || recipients.length === 0) return res.json({ received: true, ignored: true });

  const at = event.created_at || new Date().toISOString();
  const detail = d.bounce
    ? [d.bounce.type, d.bounce.subType, d.bounce.message].filter(Boolean).join(' — ')
    : type === 'email.failed' ? (d.failed && d.failed.reason ? `Send failed — ${d.failed.reason}` : 'Send failed')
    : type === 'email.complained' ? 'Recipient reported the email as spam'
    : type === 'email.delivery_delayed' ? 'Delivery delayed by the recipient mail server'
    : '';

  for (const to of recipients) {
    try {
      // The customer record: tags.emailStatus is what the app shows and warns on.
      const { data: custs, error: custErr } = await supabase.from('customers').select('id, tags').ilike('email', ilikeLiteral(to));
      if (custErr) throw custErr;
      for (const c of custs || []) {
        const tags = { ...(c.tags || {}) };
        const prev = tags.emailStatus || null;
        if (state === 'delivered') {
          // A delay that later delivers clears itself; a bounce or complaint stays
          // until the address is changed in the app.
          if (!(prev && prev.state === 'delayed')) continue;
          delete tags.emailStatus;
        } else {
          if (prev && (prev.state === 'bounced' || prev.state === 'complained') && state === 'delayed') continue;
          tags.emailStatus = { state, at, detail, subject: d.subject || '', emailId: d.email_id || '' };
        }
        const { error: upErr } = await supabase.from('customers').update({ tags, updated_at: new Date().toISOString() }).eq('id', c.id);
        if (upErr) throw upErr;
      }
      if (state !== 'delivered') {
        // Mark the most recent send to this address in the app's email log.
        const since = new Date(Date.now() - 7 * 86400000).toISOString();
        const { data: logs } = await supabase.from('email_log').select('id, metadata')
          .ilike('recipient_email', ilikeLiteral(to)).gte('created_at', since).order('created_at', { ascending: false }).limit(1);
        if (logs && logs[0]) {
          await supabase.from('email_log').update({ status: state, metadata: { ...(logs[0].metadata || {}), deliveryEvent: { type, at, detail } } }).eq('id', logs[0].id);
        }
      }
    } catch (e) {
      console.error(`Resend webhook: could not record ${type} for ${to}:`, e.message);
    }
  }
  console.log(`Resend ${type}: ${recipients.join(', ')}${detail ? ' — ' + detail : ''}`);
  res.json({ received: true });
}

app.listen(PORT, () => {
  console.log(`
🏊 Pool Authority Payment Server
================================
Server running on port ${PORT}
Stripe: ${process.env.STRIPE_SECRET_KEY?.startsWith('sk_live') ? 'Connected (LIVE)' : 'Connected (Test Mode)'}

Endpoints:
- POST /api/create-checkout-session - Create payment session
- POST /api/create-payment-link - Create reusable payment link
- GET  /api/payment-status/:sessionId - Check payment status
- POST /api/webhook - Stripe webhook handler
- GET  /api/payments - List all payments
- GET  /payment-success - Customer payment success page
- GET  /payment-cancelled - Customer payment cancelled page
- POST /api/process-pool360 - Auto-import Pool360 PDF
- POST /api/tech-assist - AI diagnostic assistant
- POST /api/tech-assist/rate - Rate diagnostic session
- POST /api/knowledge/upload - Upload file to knowledge base
- GET  /api/knowledge/stats - Knowledge base stats
- POST /api/send-email - Send generic HTML email
- POST /send-invoice - Send invoice/payment reminder
- POST /send-weekly-update - Send service update/job emails
- POST /send-quote - Send quote email

Pool360 Import: ${supabase ? 'Enabled' : 'Disabled (set SUPABASE_SERVICE_ROLE_KEY)'}
Email: ${RESEND_API_KEY ? 'Configured (Resend)' : 'Not configured (set RESEND_API_KEY)'}
AI Tech Assist: ${(anthropic && openai) ? 'Enabled' : 'Disabled (set ANTHROPIC_API_KEY + OPENAI_API_KEY)'}
Ready!
  `);
});

module.exports = app;
