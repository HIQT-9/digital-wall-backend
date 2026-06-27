require("dotenv").config();
const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const { v4: uuidv4 } = require("uuid");
const Stripe = require("stripe");

const app = express();
const stripe = Stripe(process.env.STRIPE_SECRET_KEY || "sk_test_missing");
const PORT = process.env.PORT || 4242;
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5500";

const dataDir = path.join(__dirname, "data");
const uploadDir = path.join(__dirname, "uploads");
const adsFile = path.join(dataDir, "ads.json");
const pendingFile = path.join(dataDir, "pending.json");

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(uploadDir, { recursive: true });
if (!fs.existsSync(adsFile)) fs.writeFileSync(adsFile, "[]");
if (!fs.existsSync(pendingFile)) fs.writeFileSync(pendingFile, "[]");

app.use(cors());
app.use("/uploads", express.static(uploadDir));

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8") || "[]");
}
function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}
function saveBase64File(base64Data, originalName) {
  const match = base64Data.match(/^data:(.+);base64,(.+)$/);
  if (!match) throw new Error("Invalid file data");
  const mime = match[1];
  const buffer = Buffer.from(match[2], "base64");
  const ext = path.extname(originalName || "") || (mime.includes("video") ? ".mp4" : ".png");
  const fileName = `${uuidv4()}${ext}`;
  const filePath = path.join(uploadDir, fileName);
  fs.writeFileSync(filePath, buffer);
  return `/uploads/${fileName}`;
}
function randomPosition() {
  return {
    x: Math.floor(Math.random() * 5900),
    y: Math.floor(Math.random() * 3900)
  };
}

// Normal JSON routes
app.use((req, res, next) => {
  if (req.originalUrl === "/webhook") return next();
  express.json({ limit: "25mb" })(req, res, next);
});

app.get("/", (req, res) => {
  res.send("Digital Wall backend is running");
});

app.get("/api/ads", (req, res) => {
  const ads = readJson(adsFile);
  const now = Date.now();
  const activeAds = ads.filter(ad => new Date(ad.expiresAt).getTime() > now && ad.status === "active");
  res.json(activeAds);
});

app.get("/api/bookings/:email", (req, res) => {
  const email = decodeURIComponent(req.params.email).toLowerCase();
  const ads = readJson(adsFile).filter(ad => (ad.buyerEmail || "").toLowerCase() === email);
  res.json(ads);
});

app.get("/api/history", (req, res) => {
  const active = readJson(adsFile);
  const pending = readJson(pendingFile);
  const all = [...active, ...pending]
    .sort((a, b) => new Date(b.createdAt || b.activatedAt || 0) - new Date(a.createdAt || a.activatedAt || 0))
    .slice(0, 100);
  res.json(all);
});

app.post("/api/create-checkout-session", async (req, res) => {
  try {
    const { buyerName, buyerEmail, buyerPhone, brandTitle, productDetails, productLink, mediaType, boxes, days, amount, fileData, fileName } = req.body;
    if (!buyerName || !buyerEmail || !buyerPhone || !brandTitle || !productDetails || !fileData) {
      return res.status(400).json({ error: "Missing required details" });
    }
    const safeBoxes = Math.max(1, Number(boxes || 1));
    const safeDays = Math.max(1, Number(days || 1));
    const totalUsd = safeBoxes + safeDays; // $1 per box + $1 per day
    const fileUrl = saveBase64File(fileData, fileName);
    const bookingId = uuidv4();
    const pending = readJson(pendingFile);
    pending.push({
      bookingId,
      buyerName,
      buyerEmail,
      buyerPhone,
      brandTitle,
      productDetails,
      productLink,
      mediaType,
      boxes: safeBoxes,
      days: safeDays,
      amount: totalUsd,
      fileUrl,
      status: "pending",
      createdAt: new Date().toISOString()
    });
    writeJson(pendingFile, pending);

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer_email: buyerEmail,
      line_items: [
        {
          price_data: {
            currency: "usd",
            product_data: {
              name: `Digital Wall Ad Space`,
              description: `${safeBoxes} space unit(s), ${safeDays} day(s)`
            },
            unit_amount: totalUsd * 100
          },
          quantity: 1
        }
      ],
      metadata: { bookingId },
      success_url: `${FRONTEND_URL}?payment=success&booking=${bookingId}`,
      cancel_url: `${FRONTEND_URL}?payment=cancelled`
    });

    res.json({ url: session.url });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Could not create payment session" });
  }
});

// Stripe webhook route needs raw body
app.post("/webhook", express.raw({ type: "application/json" }), (req, res) => {
  const sig = req.headers["stripe-signature"];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET || "whsec_missing");
  } catch (err) {
    console.error("Webhook signature failed:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    const bookingId = session.metadata.bookingId;
    const pending = readJson(pendingFile);
    const index = pending.findIndex(p => p.bookingId === bookingId);
    if (index !== -1) {
      const booking = pending[index];
      const pos = randomPosition();
      const activated = {
        ...booking,
        ...pos,
        status: "active",
        paymentId: session.payment_intent,
        activatedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + booking.days * 24 * 60 * 60 * 1000).toISOString()
      };
      const ads = readJson(adsFile);
      ads.push(activated);
      writeJson(adsFile, ads);
      pending.splice(index, 1);
      writeJson(pendingFile, pending);
      console.log("Activated booking:", bookingId);
    }
  }

  res.json({ received: true });
});

app.listen(PORT, () => console.log(`Digital Wall backend running on port ${PORT}`));
