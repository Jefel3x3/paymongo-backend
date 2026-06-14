require('dotenv').config();
const express  = require('express');
const cors     = require('cors');
const axios    = require('axios');
const admin    = require('firebase-admin');

const app = express();

const ALLOWED_ORIGINS = [
  'https://jsplendingapp.web.app',
  'https://jsplendingapp.firebaseapp.com',
  'http://localhost:5173',
  'http://localhost:3000',
  process.env.FRONTEND_URL,
].filter(Boolean);

app.use(cors({
  origin: (origin, cb) => {
    // allow requests with no origin (Postman, curl, mobile apps)
    if (!origin || ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    cb(new Error(`CORS blocked: ${origin}`));
  },
}));
app.use(express.json());

// ── Firebase Admin ────────────────────────────────────────────────────────────
let db;
try {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
  });
  db = admin.firestore();
  console.log('Firebase Admin connected.');
} catch (e) {
  console.error('Firebase Admin init failed:', e.message);
}

// ── PayMongo helpers ──────────────────────────────────────────────────────────
const PM_BASE = 'https://api.paymongo.com/v1';

function pmAuth() {
  return 'Basic ' + Buffer.from(`${process.env.PAYMONGO_SECRET_KEY}:`).toString('base64');
}

function pmRequest(method, path, data) {
  return axios({ method, url: `${PM_BASE}${path}`, data,
    headers: { Authorization: pmAuth(), 'Content-Type': 'application/json' },
  });
}

// ── Routes ────────────────────────────────────────────────────────────────────

app.get('/', (_, res) => res.json({ status: 'ok', service: 'JSP Lending PayMongo Backend' }));
app.get('/health', (_, res) => res.json({ status: 'ok' }));

// POST /api/create-checkout
// Creates a PayMongo Checkout Session and returns the hosted checkout URL.
app.post('/api/create-checkout', async (req, res) => {
  const { loanId, borrowerId, amount, borrowerName, successUrl, cancelUrl } = req.body;

  if (!loanId || !borrowerId || !amount || !successUrl || !cancelUrl) {
    return res.status(400).json({ error: 'Missing required fields.' });
  }

  try {
    const { data } = await pmRequest('post', '/checkout_sessions', {
      data: {
        attributes: {
          payment_method_types: ['gcash', 'paymaya', 'card', 'qrph'],
          line_items: [{
            name:        'Loan Payment — JSP Lending',
            description: `Borrower: ${borrowerName || 'N/A'}`,
            amount:      Math.round(Number(amount) * 100), // centavos
            currency:    'PHP',
            quantity:    1,
          }],
          payment_intent_data: {
            metadata: { loanId, borrowerId, amount: String(amount) },
          },
          success_url:          successUrl,
          cancel_url:           cancelUrl,
          description:          'JSP Lending — Loan Payment',
          send_email_receipt:   false,
          show_description:     true,
          metadata:             { loanId, borrowerId, amount: String(amount) },
        },
      },
    });

    const session = data.data;
    res.json({ checkoutUrl: session.attributes.checkout_url, sessionId: session.id });
  } catch (err) {
    const msg = err.response?.data?.errors?.[0]?.detail ?? err.message;
    console.error('[create-checkout]', msg);
    res.status(500).json({ error: msg });
  }
});

// GET /api/verify-checkout/:sessionId
// Called by the frontend after PayMongo redirects back. Checks payment status,
// then records the payment in Firestore if successful.
app.get('/api/verify-checkout/:sessionId', async (req, res) => {
  const { sessionId } = req.params;

  try {
    const { data } = await pmRequest('get', `/checkout_sessions/${sessionId}`);
    const session  = data.data;

    // payment_intent is nested under attributes
    const pi     = session.attributes.payment_intent;
    const status = pi?.attributes?.status ?? pi?.data?.attributes?.status;
    const meta   = session.attributes.metadata ?? {};

    if (status !== 'succeeded') {
      return res.json({ success: false, status: status ?? 'pending' });
    }

    const { loanId, borrowerId, amount } = meta;
    const amountNum = parseFloat(amount);

    // Idempotency — don't record the same session twice
    const existing = await db.collection('payments')
      .where('paymongoSessionId', '==', sessionId).limit(1).get();
    if (!existing.empty) {
      return res.json({
        success:         true,
        alreadyRecorded: true,
        receiptNo:       existing.docs[0].data().receiptNo,
      });
    }

    const receiptNo = `RCP-PM-${Date.now()}`;

    // 1. Create payment record
    await db.collection('payments').add({
      loanId,
      borrowerId,
      amount:            amountNum,
      method:            'PayMongo',
      receiptNo,
      status:            'confirmed',
      paymongoSessionId: sessionId,
      date:              new Date().toISOString().split('T')[0],
      createdAt:         admin.firestore.FieldValue.serverTimestamp(),
    });

    // 2. Mark the first pending/upcoming schedule entry as paid
    const schedSnap = await db.collection('paymentSchedule')
      .where('loanId', '==', loanId)
      .where('status', 'in', ['pending', 'upcoming'])
      .orderBy('dueDate')
      .limit(1)
      .get();

    if (!schedSnap.empty) {
      const s = schedSnap.docs[0];
      await s.ref.update({
        amountPaid: (s.data().amountPaid ?? 0) + amountNum,
        status:     'paid',
      });
    }

    // 3. Reduce loan remaining balance
    const loanRef  = db.collection('loans').doc(loanId);
    const loanSnap = await loanRef.get();

    if (loanSnap.exists) {
      const newBal = Math.max(0, (loanSnap.data().remainingBalance ?? 0) - amountNum);
      await loanRef.update({
        remainingBalance: newBal,
        ...(newBal === 0 ? { status: 'completed' } : {}),
      });
    }

    res.json({ success: true, receiptNo });
  } catch (err) {
    console.error('[verify-checkout]', err.message);
    res.status(500).json({ error: 'Failed to verify payment.' });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`PayMongo backend running on http://localhost:${PORT}`));
