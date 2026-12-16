import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import express from "express";
import twilio from "twilio";

const app = express();
app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ extended: false }));

// Allow browser clients (such as a front-end hosted on ship.page) to call this API
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// --- CONTACT STORE ---
const STORE_PATH = path.resolve("./contacts.json");

class ContactStore {
  constructor() {
    this.contacts = new Map();
  }

  async load() {
    try {
      const raw = await fs.readFile(STORE_PATH, "utf8");
      const list = JSON.parse(raw);
      for (const item of list) {
        this.contacts.set(item.id, item);
      }
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }

  async save() {
    await fs.writeFile(
      STORE_PATH,
      JSON.stringify(Array.from(this.contacts.values()), null, 2),
      "utf8"
    );
  }

  getById(id) {
    return this.contacts.get(id) || null;
  }

  findByChannelAddress(channel, address) {
    const target = String(address).trim();
    for (const contact of this.contacts.values()) {
      if (String(contact.channels?.[channel] || "").trim() === target) {
        return contact;
      }
    }
    return null;
  }

  async upsertChannelContact({ channel, address, name }) {
    const normalized = String(address).trim();
    let contact = this.findByChannelAddress(channel, normalized);
    if (!contact) {
      const id = `${channel}_${normalized.replace(/[^a-zA-Z0-9_-]/g, "")}`;
      contact = {
        id,
        name: name || normalized,
        channels: {},
        updatedAt: new Date().toISOString(),
      };
      this.contacts.set(id, contact);
    }
    if (name && contact.name === normalized) {
      contact.name = name;
    }
    contact.channels[channel] = normalized;
    contact.updatedAt = new Date().toISOString();
    await this.save();
    return contact;
  }

  async linkChannel(contactId, channel, address) {
    const contact = this.contacts.get(contactId);
    if (!contact) throw new Error(`Contact not found: ${contactId}`);
    contact.channels[channel] = String(address).trim();
    contact.updatedAt = new Date().toISOString();
    await this.save();
    return contact;
  }
}

const contacts = new ContactStore();
await contacts.load();

// --- NOTIFICATIONS / ACTIVITY FEED ---
const activityFeed = [];

function pushActivity(entry) {
  activityFeed.unshift({
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    time: new Date().toISOString(),
    ...entry,
  });
  if (activityFeed.length > 100) {
    activityFeed.pop();
  }
}

// --- TWILIO CLIENT (SMS / MMS) ---
const twilioClient =
  process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN
    ? twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN)
    : null;

// --- UNIFIED MESSAGING ROUTER ---
async function sendUnifiedMessage(payload = {}) {
  let {
    channel,
    to,
    contactId,
    text = "",
    type = "text",
    mediaUrl = "",
    highQuality = false,
    notify = true,
    alertWebhookUrl = process.env.NOTIFY_WEBHOOK_URL || "",
  } = payload;

  if (contactId) {
    const contact = contacts.getById(contactId);
    if (!contact) throw new Error(`Contact not found: ${contactId}`);
    channel = channel || Object.keys(contact.channels)[0];
    to = contact.channels?.[channel];
  }

  if (!channel) throw new Error("Channel is required ('messenger', 'telegram', or 'sms').");
  if (!to) throw new Error("Recipient ('to' or 'contactId') is required.");

  const hasText = typeof text === "string" && text.trim().length > 0;
  const hasMedia = typeof mediaUrl === "string" && mediaUrl.trim().length > 0;
  if (!hasText && !hasMedia) {
    throw new Error("Provide message text/emojis or a mediaUrl.");
  }

  let result;
  switch (channel) {
    case "sms":
      result = await sendSms({ to, text, mediaUrl });
      break;
    case "telegram":
      result = await sendTelegram({
        chatId: to,
        text,
        type,
        mediaUrl,
        highQuality: Boolean(highQuality),
        notify: Boolean(notify),
      });
      break;
    case "messenger":
      result = await sendMessenger({
        psid: to,
        text,
        type,
        mediaUrl,
        notify: Boolean(notify),
      });
      break;
    default:
      throw new Error(`Unsupported channel: ${channel}`);
  }

  const record = {
    direction: "outbound",
    channel,
    to,
    type,
    text,
    mediaUrl,
    highQuality: Boolean(highQuality),
    notify: Boolean(notify),
    result,
  };
  pushActivity(record);

  if (notify && alertWebhookUrl) {
    fetch(alertWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "message_sent", ...record }),
    }).catch((err) => console.error("Notification webhook error:", err.message));
  }

  return result;
}

async function sendSms({ to, text, mediaUrl }) {
  if (!twilioClient || !process.env.TWILIO_FROM_NUMBER) {
    throw new Error("Twilio credentials or TWILIO_FROM_NUMBER are not configured.");
  }

  const msgPayload = {
    from: process.env.TWILIO_FROM_NUMBER,
    to,
  };
  if (text && text.trim()) msgPayload.body = text;
  if (mediaUrl && mediaUrl.trim()) msgPayload.mediaUrl = [mediaUrl.trim()];

  const res = await twilioClient.messages.create(msgPayload);
  return { channel: "sms", id: res.sid, status: res.status };
}

async function sendTelegram({ chatId, text, type, mediaUrl, highQuality, notify }) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not configured.");

  const base = `https://api.telegram.org/bot${token}`;
  const disableNotification = notify === false;

  if (!mediaUrl || !mediaUrl.trim() || type === "text") {
    const res = await fetch(`${base}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_notification: disableNotification,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      throw new Error(`Telegram sendMessage error: ${data.description || res.statusText}`);
    }
    return {
      channel: "telegram",
      method: "sendMessage",
      id: data.result.message_id,
      chatId: data.result.chat.id,
    };
  }

  // Send uncompressed document on Telegram when highQuality is enabled for image/video
  let method = "sendDocument";
  let field = "document";

  if (type === "gif") {
    method = "sendAnimation";
    field = "animation";
  } else if (type === "audio") {
    method = "sendAudio";
    field = "audio";
  } else if (type === "voice") {
    method = "sendVoice";
    field = "voice";
  } else if (!highQuality && type === "image") {
    method = "sendPhoto";
    field = "photo";
  } else if (!highQuality && type === "video") {
    method = "sendVideo";
    field = "video";
  }

  const body = {
    chat_id: chatId,
    [field]: mediaUrl.trim(),
    disable_notification: disableNotification,
  };
  if (text && text.trim()) body.caption = text;

  const res = await fetch(`${base}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(`Telegram ${method} error: ${data.description || res.statusText}`);
  }

  return {
    channel: "telegram",
    method,
    highQuality,
    id: data.result.message_id,
    chatId: data.result.chat.id,
  };
}

async function sendMessenger({ psid, text, type, mediaUrl, notify }) {
  const pageAccessToken = process.env.MESSENGER_PAGE_ACCESS_TOKEN;
  const graphVersion = process.env.META_GRAPH_VERSION || "v21.0";
  if (!pageAccessToken) {
    throw new Error("MESSENGER_PAGE_ACCESS_TOKEN is not configured.");
  }

  const url = `https://graph.facebook.com/${graphVersion}/me/messages?access_token=${encodeURIComponent(
    pageAccessToken
  )}`;
  const notificationType = notify === false ? "SILENT_PUSH" : "REGULAR";
  const deliveries = [];

  if (mediaUrl && mediaUrl.trim() && type !== "text") {
    let attachmentType = "file";
    if (type === "image" || type === "gif") attachmentType = "image";
    else if (type === "video") attachmentType = "video";
    else if (type === "audio" || type === "voice") attachmentType = "audio";

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        recipient: { id: psid },
        messaging_type: "RESPONSE",
        notification_type: notificationType,
        message: {
          attachment: {
            type: attachmentType,
            payload: { url: mediaUrl.trim(), is_reusable: true },
          },
        },
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(`Messenger attachment error: ${data.error?.message || res.statusText}`);
    }
    deliveries.push({
      id: data.message_id,
      recipientId: data.recipient_id,
      attachmentType,
    });
  }

  if (text && text.trim()) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        recipient: { id: psid },
        messaging_type: "RESPONSE",
        notification_type: notificationType,
        message: { text },
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) {
      throw new Error(`Messenger text error: ${data.error?.message || res.statusText}`);
    }
    deliveries.push({
      id: data.message_id,
      recipientId: data.recipient_id,
      type: "text",
    });
  }

  return { channel: "messenger", deliveries };
}

// --- WEBHOOKS ---
app.post("/webhooks/telegram", async (req, res) => {
  try {
    const msg = req.body?.message || req.body?.edited_message;
    if (msg?.chat?.id) {
      const chatId = String(msg.chat.id);
      const fullName = [msg.from?.first_name, msg.from?.last_name]
        .filter(Boolean)
        .join(" ")
        .trim();
      const contact = await contacts.upsertChannelContact({
        channel: "telegram",
        address: chatId,
        name: fullName || msg.from?.username || chatId,
      });
      const contentText = msg.text || msg.caption || "";
      pushActivity({
        direction: "inbound",
        channel: "telegram",
        from: chatId,
        contact,
        text: contentText,
      });
      console.log(`[INBOUND TELEGRAM] ${contact.name} (${chatId}): ${contentText}`);
    }
    res.sendStatus(200);
  } catch (err) {
    console.error("Telegram webhook error:", err);
    res.sendStatus(500);
  }
});

app.get("/webhooks/messenger", (req, res) => {
  if (
    req.query["hub.mode"] === "subscribe" &&
    req.query["hub.verify_token"] === process.env.MESSENGER_VERIFY_TOKEN
  ) {
    return res.status(200).send(req.query["hub.challenge"]);
  }
  return res.sendStatus(403);
});

app.post("/webhooks/messenger", async (req, res) => {
  try {
    for (const entry of req.body?.entry || []) {
      for (const event of entry.messaging || []) {
        const psid = event?.sender?.id;
        if (!psid || event?.message?.is_echo) continue;
        const contact = await contacts.upsertChannelContact({
          channel: "messenger",
          address: String(psid),
          name: `Messenger ${psid}`,
        });
        const contentText = event.message?.text || "";
        pushActivity({
          direction: "inbound",
          channel: "messenger",
          from: String(psid),
          contact,
          text: contentText,
        });
        console.log(`[INBOUND MESSENGER] ${contact.name} (${psid}): ${contentText}`);
      }
    }
    res.sendStatus(200);
  } catch (err) {
    console.error("Messenger webhook error:", err);
    res.sendStatus(500);
  }
});

app.post("/webhooks/sms", async (req, res) => {
  try {
    const from = req.body?.From;
    const text = req.body?.Body || "";
    if (from) {
      const contact = await contacts.upsertChannelContact({
        channel: "sms",
        address: String(from),
        name: String(from),
      });
      pushActivity({
        direction: "inbound",
        channel: "sms",
        from: String(from),
        contact,
        text,
      });
      console.log(`[INBOUND SMS] ${from}: ${text}`);
    }
    res.type("text/xml").send("<Response></Response>");
  } catch (err) {
    console.error("SMS webhook error:", err);
    res.sendStatus(500);
  }
});

// --- API ROUTES ---
app.get("/", (_req, res) => {
  res.json({ ok: true, service: "Message-Me", status: "running" });
});

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/api/send", async (req, res) => {
  try {
    const result = await sendUnifiedMessage(req.body);
    res.json({ success: true, result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.get("/api/contacts", (_req, res) => {
  res.json({ contacts: Array.from(contacts.contacts.values()) });
});

app.post("/api/contacts/:id/link", async (req, res) => {
  try {
    const updated = await contacts.linkChannel(
      req.params.id,
      req.body.channel,
      req.body.address
    );
    res.json({ success: true, contact: updated });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.get("/api/notifications", (_req, res) => {
  res.json({ notifications: activityFeed.slice(0, 50) });
});

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Message-Me server listening on port ${port}`);
});
        
